// A commit status GitHub did not take is posted again by itself (ct-120859): refused, unanswered, or its job never
// started, it stays due on the lease until GitHub has it, with a longer wait after each try. Synthetic data only.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { MARK_GRACE_MS, MARK_TRIES_MAX } from "./ciStatus";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const SHA = "ab".repeat(20);
const T0 = Date.parse("2026-12-28T18:10:00Z");
const MIN = 60_000;
const realFetch = globalThis.fetch;

beforeEach(() => { setSystemTime(new Date(T0)); });
afterEach(() => { setSystemTime(); globalThis.fetch = realFetch; });

async function world(over: Record<string, unknown> = {}, pool: Record<string, unknown> = { name: "union-ci" }) {
  const t = convexTest(schema, allModules);
  const { host, team, lease } = await t.run(async (ctx: any) => {
    const host = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" });
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "member", joined_at: 1 });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team, repository_selection: "all" });
    await ctx.db.insert("github_installation_tokens", { installation_id: 1, token: "ghs_test", expires_at: T0 + 48 * 60 * MIN, permissions: { statuses: "write" }, created_at: T0 });
    await ctx.db.insert("ci_pools", { workspace: `team:${team}`, team_id: team, repository: REPO, branch: "main", lanes: ["linux"], last_host: "h", registered_at: 1, updated_at: 1, ...pool });
    // A finished lease whose post never came: its job still waits, or was lost.
    const lease = await ctx.db.insert("ci_leases", { workspace: `team:${team}`, team_id: team, repository: REPO, sha: SHA, lane: "linux", event: "push", status: "done", conclusion: "success", attempts: 1, queued_at: T0, updated_at: T0, mark_due_at: T0 + MARK_GRACE_MS, ...over });
    return { host, team, lease };
  });
  const sent: Array<{ state: string; context: string }> = [];
  let answer: () => Promise<Response> = async () => new Response("{}", { status: 201 });
  globalThis.fetch = (async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); return await answer(); }) as any;
  return {
    t, host, team, lease, sent,
    github: (next: () => Promise<Response>) => { answer = next; },
    at: (minutes: number) => { setSystemTime(new Date(T0 + minutes * MIN)); },
    check: () => t.action(internal.ciStatus.repostDue, {}),
    row: () => t.run(async (ctx: any) => await ctx.db.get(lease)) as Promise<any>,
  };
}

describe("repostDue", () => {
  test("a finished lease whose status never went out is posted once its grace is over, then left alone", async () => {
    const w = await world();
    w.at(1);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    w.at(3);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect(w.sent.map((s) => [s.context, s.state])).toEqual([["codecast/union-ci", "success"]]);
    const row = await w.row();
    expect(row.posted).toEqual({ state: "success", description: "union-ci passed", at: T0 + 3 * MIN });
    expect(row.mark_due_at).toBeUndefined();
    // The lease itself did not change: its readers go by updated_at.
    expect(row.updated_at).toBe(T0);
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    expect(w.sent).toHaveLength(1);
  });

  test("a refusal keeps the status due, waits longer each time, and is over once GitHub takes it", async () => {
    const w = await world();
    w.github(async () => new Response("API rate limit exceeded", { status: 403 }));
    w.at(2);
    expect(await w.check()).toEqual({ due: 1, posted: 0 });
    expect(await w.row()).toMatchObject({ mark_tries: 1, mark_due_at: T0 + 6 * MIN, mark_error: expect.stringContaining("403") });
    w.at(5);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    w.at(6);
    await w.check();
    expect(await w.row()).toMatchObject({ mark_tries: 2, mark_due_at: T0 + 14 * MIN });
    w.github(async () => new Response("{}", { status: 201 }));
    w.at(14);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    const row = await w.row();
    expect([row.mark_due_at, row.mark_tries, row.mark_error]).toEqual([undefined, undefined, undefined]);
    expect(row.posted.state).toBe("success");
  });

  test("a status GitHub never takes is given up after its tries, with the reason kept", async () => {
    const w = await world({ mark_tries: MARK_TRIES_MAX, mark_error: "GitHub answered 404" });
    w.at(2);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    expect(w.sent).toEqual([]);
    const row = await w.row();
    expect([row.mark_due_at, row.mark_error]).toEqual([undefined, "GitHub answered 404"]);
  });

  test("two lanes of one commit share a status: one request settles both", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => { const { _id, _creationTime, ...l } = await ctx.db.get(w.lease); await ctx.db.insert("ci_leases", { ...l, lane: "darwin" }); });
    w.at(2);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect(w.sent).toHaveLength(1);
    expect((await w.t.run(async (ctx: any) => await ctx.db.query("ci_leases").collect())).map((l: any) => l.mark_due_at)).toEqual([undefined, undefined]);
  });

  test("a lease that changes while its status is on the way stays due for the change", async () => {
    const w = await world({ status: "running", conclusion: undefined, host: "h1" });
    const seen = await w.row();
    await w.t.run(async (ctx: any) => { await ctx.db.patch(w.lease, { status: "done", conclusion: "failure", mark_due_at: T0 + 5 * MIN }); });
    await w.t.mutation(internal.ciStatus.settleMark, { leases: [{ id: w.lease, mark: JSON.stringify([seen.status, null, seen.host]) }], posted: { state: "pending", description: "union-ci run running on h1" } });
    expect(await w.row()).toMatchObject({ mark_due_at: T0 + 5 * MIN, posted: { state: "pending" } });
  });

  test("a pool that names no runner posts nothing, and its leases are not tried again", async () => {
    const w = await world({}, {});
    w.at(2);
    expect(await w.check()).toEqual({ due: 1, posted: 0 });
    expect((await w.row()).mark_due_at).toBeUndefined();
    expect(w.sent).toEqual([]);
  });

  test("a post that gets no answer ends within its limit", async () => {
    const w = await world();
    let signal: AbortSignal | undefined;
    const took = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: any) => { signal = init.signal; return await took(url, init); }) as any;
    w.at(2);
    await w.check();
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

// A post from before a change can reach GitHub after the change's own: the status is posted again until GitHub holds
// the commit's state as it stands.
describe("an older post that lands last", () => {
  const running = { status: "running", conclusion: undefined, host: "h1", mark_due_at: undefined };
  const GitHub = {
    takes: async () => new Response("{}", { status: 201 }),
    refuses: async () => new Response("abuse detection", { status: 403 }),
    never: async (): Promise<Response> => { throw new Error("The signal has been aborted"); },
  };
  /** The run's pending post, held on its way while `meanwhile` happens and its own post is taken; then `came` of it. */
  const slow = (w: Awaited<ReturnType<typeof world>>, meanwhile: () => Promise<unknown>, came: () => Promise<Response>, after = GitHub.takes) =>
    w.github(async () => {
      w.github(GitHub.takes);
      await w.t.action(internal.ciStatus.postLease, { lease_id: (await meanwhile()) as any });
      w.github(after);
      return await came();
    });
  const finish = (w: Awaited<ReturnType<typeof world>>) => async () => {
    await w.t.run(async (ctx: any) => { await ctx.db.patch(w.lease, { status: "done", conclusion: "success", updated_at: T0 + 1000, mark_due_at: T0 + MARK_GRACE_MS }); });
    return w.lease;
  };

  test("a pending that got no answer, after the pass was taken: the pass is posted again", async () => {
    const w = await world(running);
    slow(w, finish(w), GitHub.never);
    await expect(w.t.action(internal.ciStatus.postLease, { lease_id: w.lease })).rejects.toThrow("aborted");
    expect(w.sent.map((s) => s.state)).toEqual(["pending", "success"]);
    w.at(3);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect(w.sent.at(-1)!.state).toBe("success");
    expect(await w.row()).toMatchObject({ posted: { state: "success" } });
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
  });

  test("a pending GitHub took last, and the pass sent after it refused: the pass is posted again", async () => {
    const w = await world(running);
    slow(w, finish(w), GitHub.takes, GitHub.refuses);
    expect(await w.t.action(internal.ciStatus.postLease, { lease_id: w.lease })).toMatchObject({ posted: false });
    expect(w.sent.map((s) => s.state)).toEqual(["pending", "success", "success"]);
    expect((await w.row()).posted.state).toBe("pending");
    w.github(GitHub.takes);
    w.at(3);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect((await w.row()).posted.state).toBe("success");
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
  });

  test("a pass that got no answer, after another lane joined and posted its pending: the pending is posted again", async () => {
    const w = await world({ mark_due_at: undefined });
    slow(w, () => w.t.run(async (ctx: any) => {
      const { _id, _creationTime, conclusion, ...l } = await ctx.db.get(w.lease);
      return await ctx.db.insert("ci_leases", { ...l, lane: "darwin", status: "queued", updated_at: T0 + 1000, mark_due_at: T0 + MARK_GRACE_MS });
    }), GitHub.never);
    await expect(w.t.action(internal.ciStatus.postLease, { lease_id: w.lease })).rejects.toThrow("aborted");
    expect(w.sent.map((s) => s.state)).toEqual(["success", "pending"]);
    w.at(3);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect(w.sent.at(-1)!.state).toBe("pending");
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
  });
});

test("every change of a lease makes its status due, and the post that GitHub takes settles it", async () => {
  const w = await world({ status: "queued", conclusion: undefined, mark_due_at: undefined, mark_tries: 5, mark_error: "old" });
  // The jobs a change schedules never start here: the queue stands still.
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (() => 0) as any;
  try {
    const as = w.t.withIdentity({ subject: `${w.host}|session` });
    const run = { repository: REPO, sha: SHA, lane: "linux" as const, host: "h1", run_id: "r1" };
    expect(await as.mutation(api.ciLeases.claim, run)).toMatchObject({ claimed: true });
    expect(await w.row()).toMatchObject({ status: "running", mark_due_at: T0 + MARK_GRACE_MS });
    expect((await w.row()).mark_tries).toBeUndefined();
    w.at(10);
    await as.mutation(api.ciLeases.finish, { ...run, conclusion: "success" });
    expect((await w.row()).mark_due_at).toBe(T0 + 10 * MIN + MARK_GRACE_MS);
    expect(w.sent).toEqual([]);
    // The check posts it although the queue still stands still.
    w.at(12);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect(w.sent.map((s) => s.state)).toEqual(["success"]);
  } finally {
    globalThis.setTimeout = realTimeout;
  }
});

test("staff switch the check and the lateness probe off and on again with no deploy, and nobody else can", async () => {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const boss = await ctx.db.insert("users", { name: "Staff", email: "staff@acme.dev", staff: true });
    for (const [user_id, token] of [[boss, "staff_clisecret"], [w.host, "member_clisecret"]]) await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(token), name: "cli", created_at: T0, last_used_at: T0 });
  });
  const turn = (on: boolean, api_token = "staff_clisecret") => w.t.mutation(api.systemConfig.setJobQueueChecks, { on, api_token });
  await expect(turn(false, "member_clisecret")).rejects.toThrow("Admin access required");
  w.at(2);
  expect(await turn(false)).toEqual({ on: false });
  expect(await w.check()).toEqual({ due: 0, posted: 0 });
  expect(await w.t.mutation(internal.jobLag.take, {})).toBeNull();
  expect(await w.t.run(async (ctx: any) => [await ctx.db.query("job_probes").collect(), await ctx.db.system.query("_scheduled_functions").collect()])).toEqual([[], []]);
  expect(w.sent).toEqual([]);
  // The status stayed due, so it goes out once the check is back.
  await turn(true);
  expect(await w.check()).toEqual({ due: 1, posted: 1 });
});
