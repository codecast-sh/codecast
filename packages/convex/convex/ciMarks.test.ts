// A commit status GitHub did not take is posted again by itself (ct-120859): refused, unanswered, or its job never
// started, it stays due on the lease until GitHub has it, with a longer wait after each try. Synthetic data only.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { CATCH_UP_KEY, MARK_GRACE_MS, MARK_TRIES_MAX, markRunDue } from "./ciStatus";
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
    await w.t.run(async (ctx: any) => { await ctx.db.patch(w.lease, { status: "done", conclusion: "failure", mark_due_at: T0 + 5 * MIN }); });
    await w.t.mutation(internal.ciStatus.settleMark, { leases: [{ id: w.lease, due: T0 + MARK_GRACE_MS }], sent: { state: "pending", description: "union-ci run running on h1" }, taken: true });
    // Due anew, so the change's own post, sent before this one ended, does not settle it.
    expect(await w.row()).toMatchObject({ mark_due_at: T0 + 5 * MIN + 1, posted: { state: "pending" } });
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
    await expect(w.t.action(internal.ciStatus.postLease, { lease_id: w.lease })).rejects.toThrow("403");
    expect(w.sent.map((s) => s.state)).toEqual(["pending", "success", "success"]);
    expect((await w.row()).posted.state).toBe("pending");
    w.github(GitHub.takes);
    w.at(3);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect((await w.row()).posted.state).toBe("success");
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
  });

  /** GitHub holding every request until the test answers it, in any order. */
  const holding = () => {
    const held: Array<{ state: string; take: () => void; refuse: () => void; drop: () => void }> = [];
    globalThis.fetch = ((_url: string, init: any) => new Promise((res, rej) => held.push({
      state: JSON.parse(init.body).state,
      take: () => res(new Response("{}", { status: 201 })),
      refuse: () => res(new Response("abuse detection", { status: 403 })),
      drop: () => rej(new Error("The signal has been aborted")),
    }))) as any;
    const until = async (n: number) => { for (let i = 0; held.length < n; i++) { if (i > 500) throw new Error(`only ${held.length} of ${n} requests came`); await new Promise((r) => setTimeout(r, 10)); } };
    return { held, until };
  };
  const passes = async (w: Awaited<ReturnType<typeof world>>) => {
    const again: string[] = [];
    globalThis.fetch = (async (_url: string, init: any) => { again.push(JSON.parse(init.body).state); return new Response("{}", { status: 201 }); }) as any;
    w.at(3);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    expect(again).toEqual(["success"]);
  };

  test("a pending that ends while the pass is still on its way: the pass's answer does not settle it", async () => {
    for (const how of ["drop", "take, then the pass sent after it refused"]) {
      const w = await world({ ...running, mark_due_at: T0 + MARK_GRACE_MS });
      const { held, until } = holding();
      const old = w.t.action(internal.ciStatus.postLease, { lease_id: w.lease }).catch((e: any) => String(e));
      await until(1);
      const pass = finish(w)().then((id) => w.t.action(internal.ciStatus.postLease, { lease_id: id as any }));
      await until(2);
      if (how === "drop") held[0]!.drop();
      else { held[0]!.take(); await until(3); held[2]!.refuse(); }
      expect(await old).toMatch(/aborted|403/);
      held[1]!.take();
      await pass;
      expect(held.map((h) => h.state)).toEqual(how === "drop" ? ["pending", "success"] : ["pending", "success", "success"]);
      await passes(w);
      setSystemTime(new Date(T0));
    }
  });

  test("the run's own record posts as its lease does: its late pending is replaced too, its verdict goes out at once", async () => {
    const w = await world({ ...running, run_id: "r1", mark_due_at: T0 + MARK_GRACE_MS });
    const record = (over: Record<string, unknown>) => w.t.run(async (ctx: any) => {
      const row = await ctx.db.query("commit_ci").first();
      if (row) await ctx.db.patch(row._id, over);
      else await ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: SHA, name: "union-ci", kind: "runner", run_kind: "main", host: "h1", run_id: "castci-r1", started_at: T0, updated_at: T0, jobs: [], ...over });
    });
    const post = () => w.t.action(internal.ciStatus.post, { team_id: w.team, user_id: w.host, repository: REPO, sha: SHA, name: "union-ci", run_kind: "main" });
    await record({ status: "in_progress" });
    const { held, until } = holding();
    const old = post().catch((e: any) => String(e));
    await until(1);
    // The verdict is recorded while the lease still runs.
    await record({ status: "completed", conclusion: "success", updated_at: T0 + 500 });
    const verdict = post();
    await until(2);
    held[1]!.take();
    await verdict;
    const pass = finish(w)().then((id) => w.t.action(internal.ciStatus.postLease, { lease_id: id as any }));
    await until(3);
    held[2]!.take();
    await pass;
    held[0]!.drop();
    expect(await old).toContain("aborted");
    expect(held.map((h) => h.state)).toEqual(["pending", "success", "success"]);
    await passes(w);
  });

  test("a run started by hand after its commit's lease ended posts its own verdict, and the lease's refused status is not put over it", async () => {
    const w = await world({ conclusion: "infra", run_id: "r1" });
    w.github(GitHub.refuses);
    await expect(w.t.action(internal.ciStatus.postLease, { lease_id: w.lease })).rejects.toThrow("403");
    w.github(GitHub.takes);
    w.sent.length = 0;
    w.at(1);
    await w.t.run((ctx: any) => ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: SHA, name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", host: "h2", run_id: "castci-byhand", started_at: T0, updated_at: T0 + MIN, jobs: [] }));
    expect(await w.t.action(internal.ciStatus.post, { team_id: w.team, user_id: w.host, repository: REPO, sha: SHA, name: "union-ci", run_kind: "main" })).toMatchObject({ posted: true, state: "success" });
    for (const minute of [3, 10, 60, 300]) {
      w.at(minute);
      expect(await w.check()).toEqual({ due: 0, posted: 0 });
    }
    expect(w.sent.map((s) => s.state)).toEqual(["success"]);
  });

  test("two posts of a run started by hand that cross: its late pending does not stay over its pass", async () => {
    const w = await world({ conclusion: "infra", run_id: "r1", mark_due_at: undefined });
    const byHand = (over: Record<string, unknown>) => w.t.run(async (ctx: any) => {
      const row = await ctx.db.query("commit_ci").first();
      if (row) await ctx.db.patch(row._id, over);
      else await ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: SHA, name: "union-ci", kind: "runner", run_kind: "main", host: "h2", run_id: "castci-byhand", started_at: T0, jobs: [], ...over });
    });
    const post = () => w.t.action(internal.ciStatus.post, { team_id: w.team, user_id: w.host, repository: REPO, sha: SHA, name: "union-ci", run_kind: "main" });
    await byHand({ status: "in_progress", updated_at: T0 + 500 });
    const { held, until } = holding();
    const old = post().catch((e: any) => String(e));
    await until(1);
    await byHand({ status: "completed", conclusion: "success", updated_at: T0 + 1000 });
    const pass = post();
    await until(2);
    held[0]!.drop();
    expect(await old).toContain("aborted");
    held[1]!.take();
    await pass;
    expect(held.map((h) => h.state)).toEqual(["pending", "success"]);
    await passes(w);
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

// Every pair of writers, whatever is stored, and both orders of arrival: GitHub ends on what is stored.
describe("whoever posts, and whichever post lands last, GitHub ends on what is stored now", () => {
  type Mark = "pending" | "success" | "failure" | "error";
  const WRITERS = ["the lease", "the retry", "the catch-up", "a run by hand"] as const;
  type Writer = (typeof WRITERS)[number];
  type World = Awaited<ReturnType<typeof world>>;
  const run = (w: World) => ({ team_id: w.team, repository: REPO, sha: SHA, name: "union-ci", run_kind: "main" as const });

  /** GitHub: `mark` is the last status that reached it, also when its answer never came back. */
  const github = () => {
    const g = { mark: null as Mark | null, requests: 0, open: false, held: [] as Array<{ state: Mark; land: (how: "taken" | "unanswered" | "refused") => void }> };
    globalThis.fetch = ((_url: string, init: any) => new Promise((res, rej) => {
      const state = JSON.parse(init.body).state as Mark;
      g.requests++;
      const land = (how: "taken" | "unanswered" | "refused") => {
        if (how !== "refused") g.mark = state;
        if (how === "unanswered") rej(new Error("The signal has been aborted"));
        else res(new Response("{}", { status: how === "taken" ? 201 : 403 }));
      };
      if (g.open) land("taken");
      else g.held.push({ state, land });
    })) as any;
    const until = async (n: number) => { for (let i = 0; g.held.length < n; i++) { if (i > 2000) throw new Error(`only ${g.held.length} of ${n} requests came`); await new Promise((r) => setTimeout(r, 1)); } };
    return { g, until };
  };

  /** Store `mark` as `writer` does and start its post. */
  const write = async (w: World, writer: Writer, mark: Mark): Promise<unknown> => {
    const now = Date.now();
    await w.t.run(async (ctx: any) => {
      const lease = await ctx.db.get(w.lease);
      if (writer === "a run by hand") {
        // It counts once the pool is not running the commit: that run broke, and its own post was lost.
        if (lease.status === "running") await ctx.db.patch(w.lease, { status: "done", conclusion: "infra", updated_at: now - 1000 });
        const fields = { run_id: `castci-byhand-${now}`, started_at: now, updated_at: now, status: mark === "pending" ? "in_progress" : "completed", conclusion: mark === "pending" ? undefined : mark === "error" ? "infra" : mark };
        const row = await ctx.db.query("commit_ci").first();
        if (row) await ctx.db.patch(row._id, fields);
        else await ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: SHA, name: "union-ci", kind: "runner", run_kind: "main", host: "h2", jobs: [], ...fields });
        await markRunDue(ctx, run(w));
        return;
      }
      await ctx.db.patch(w.lease, {
        ...(mark === "pending" ? { status: "running", conclusion: undefined } : { status: "done", conclusion: mark === "error" ? "infra" : mark }),
        host: "h1", run_id: `r${now}`, claimed_at: now, updated_at: now, mark_tries: undefined, mark_error: undefined,
        mark_due_at: writer === "the lease" ? now + MARK_GRACE_MS : writer === "the retry" ? now : undefined,
      });
      if (writer !== "the catch-up") return;
      // A lease from before the retry existed: nothing ever noted a post on it.
      await ctx.db.patch(w.lease, { posted: undefined });
      const done = await ctx.db.query("system_config").withIndex("by_key", (q: any) => q.eq("key", CATCH_UP_KEY)).unique();
      if (done) await ctx.db.delete(done._id);
    });
    const post: Promise<unknown> = writer === "the lease" ? w.t.action(internal.ciStatus.postLease, { lease_id: w.lease })
      : writer === "a run by hand" ? w.t.action(internal.ciStatus.post, { ...run(w), user_id: w.host })
      : w.check();
    return post.catch((e: any) => String(e));
  };

  const ARRIVALS = [
    { last: "older", older: "taken", newer: "taken" }, { last: "older", older: "unanswered", newer: "taken" },
    { last: "older", older: "taken", newer: "refused" }, { last: "older", older: "unanswered", newer: "refused" },
    { last: "newer", older: "taken", newer: "taken" }, { last: "newer", older: "unanswered", newer: "taken" },
  ] as const;

  for (const first of WRITERS) for (const second of WRITERS) test(`${first}, then ${second}`, async () => {
    const wrong: string[] = [];
    for (const stored of ["pending", "success", "failure", "error"] as Mark[]) for (const how of ARRIVALS) {
      setSystemTime(new Date(T0));
      const w = await world({ conclusion: "infra", run_id: "r0", queued_at: T0 - 20 * MIN, claimed_at: T0 - 20 * MIN, updated_at: T0 - 10 * MIN, mark_due_at: undefined });
      const { g, until } = github();
      const before: Mark = stored === "pending" ? "success" : "pending";
      const older = write(w, first, before);
      await until(1);
      w.at(1);
      const newer = write(w, second, stored);
      await until(2);
      const label = `${stored}, ${JSON.stringify(how)}`;
      expect([label, ...g.held.map((h) => h.state)]).toEqual([label, before, stored]);
      g.open = true;
      const land = { older: async () => { g.held[0]!.land(how.older); await older; }, newer: async () => { g.held[1]!.land(how.newer); await newer; } };
      if (how.last === "older") { await land.newer(); await land.older(); } else { await land.older(); await land.newer(); }
      for (const minute of [4, 12, 60, 300]) { w.at(minute); await w.check(); }
      const requests = g.requests;
      w.at(600);
      const rest = await w.check();
      if (g.mark !== stored || rest.due || g.requests !== requests) wrong.push(`${label}: GitHub has ${g.mark}, ${rest.due} still due`);
    }
    expect(wrong).toEqual([]);
  });

  test("a commit no lease was made for: a run by hand's pending that lands after its pass is replaced", async () => {
    for (const how of ["taken", "unanswered"] as const) {
      setSystemTime(new Date(T0));
      const w = await world();
      await w.t.run((ctx: any) => ctx.db.delete(w.lease));
      const { g, until } = github();
      const store = (over: Record<string, unknown>) => w.t.run(async (ctx: any) => {
        const row = await ctx.db.query("commit_ci").first();
        if (row) await ctx.db.patch(row._id, over);
        else await ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: SHA, name: "union-ci", kind: "runner", run_kind: "main", host: "h2", run_id: "castci-byhand", started_at: T0, updated_at: T0, jobs: [], ...over });
      });
      const post = () => w.t.action(internal.ciStatus.post, { ...run(w), user_id: w.host });
      await store({ status: "in_progress" });
      const older = post();
      await until(1);
      await store({ status: "completed", conclusion: "success", updated_at: T0 + 1000 });
      const newer = post();
      await until(2);
      g.open = true;
      g.held[1]!.land("taken");
      await newer;
      g.held[0]!.land(how);
      expect(await older).toMatchObject({ posted: true, state: "success" });
      expect(g.mark).toBe("success");
    }
  });
});

describe("the catch-up after the deploy", () => {
  const HOUR = 60 * MIN;
  /** Leases as they stood before mark_due_at existed. */
  const old = (w: Awaited<ReturnType<typeof world>>, leases: Array<Record<string, unknown>>) => w.t.run(async (ctx: any) => {
    const { _id, _creationTime, mark_due_at, ...base } = await ctx.db.get(w.lease);
    const ids: any[] = [];
    for (const l of leases) ids.push(await ctx.db.insert("ci_leases", { ...base, ...l }));
    return ids;
  });
  const sha = (n: number) => n.toString(16).padStart(40, "0");
  const get = (w: Awaited<ReturnType<typeof world>>, id: any) => w.t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  const taken = { posted: { state: "success", description: "union-ci passed", at: T0 }, mark_due_at: undefined };

  test("an old lease without the field gets its status, one GitHub took stays, one older than four hours too, and it happens once", async () => {
    const w = await world(taken);
    const [late, longAgo] = await old(w, [{ sha: sha(1), posted: undefined, updated_at: T0 - 3 * HOUR }, { sha: sha(2), posted: undefined, updated_at: T0 - 5 * HOUR }]);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    expect(w.sent.map((s) => s.state)).toEqual(["success"]);
    expect(await get(w, late)).toMatchObject({ posted: { state: "success", at: T0 } });
    expect((await get(w, late)).mark_due_at).toBeUndefined();
    expect((await get(w, longAgo)).posted).toBeUndefined();
    expect(await w.row()).toMatchObject({ posted: taken.posted });
    w.at(2);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    // Over: a lease like the first is left alone from here on.
    const [after] = await old(w, [{ sha: sha(3), posted: undefined, updated_at: T0 }]);
    w.at(4);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    expect((await get(w, after)).posted).toBeUndefined();
    expect(w.sent).toHaveLength(1);
  });

  test("ten a pass, what is due first, then main and asked landings, then other pull requests, the newest first", async () => {
    const w = await world();
    const urls: string[] = [];
    const took = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: any) => { urls.push(String(url).slice(-40)); return await took(url, init); }) as any;
    await old(w, [
      ...Array.from({ length: 11 }, (_, i) => ({ sha: sha(i + 1), event: "pull_request", landing: `b${i}`, updated_at: T0 - (i + 1) * MIN })),
      { sha: sha(20), updated_at: T0 - 90 * MIN },
      { sha: sha(21), updated_at: T0 - 80 * MIN },
      { sha: sha(22), event: "pull_request", landing: "b", asked_run_id: "run1", updated_at: T0 - 85 * MIN },
    ]);
    w.at(2);
    expect(await w.check()).toEqual({ due: 10, posted: 10 });
    expect(urls).toEqual([SHA, sha(21), sha(22), sha(20), ...[1, 2, 3, 4, 5, 6].map(sha)]);
    w.at(4);
    expect(await w.check()).toEqual({ due: 5, posted: 5 });
    expect(urls.slice(10)).toEqual([7, 8, 9, 10, 11].map(sha));
    w.at(6);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
  });

  test("a refusal is tried again as any other, and two lanes of a commit take one request", async () => {
    const w = await world(taken);
    const [linux, darwin] = await old(w, [{ sha: sha(1), posted: undefined }, { sha: sha(1), lane: "darwin", posted: undefined }]);
    w.github(async () => new Response("API rate limit exceeded", { status: 403 }));
    expect(await w.check()).toEqual({ due: 1, posted: 0 });
    w.at(2);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    w.github(async () => new Response("{}", { status: 201 }));
    w.at(4);
    expect(await w.check()).toEqual({ due: 1, posted: 1 });
    for (const id of [linux, darwin]) expect(await get(w, id)).toMatchObject({ posted: { state: "success" } });
    w.at(60);
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    expect(w.sent).toHaveLength(2);
  });

  test("it waits while the check is switched off, and posts the later verdict of a run started by hand, not the lease's own", async () => {
    const w = await world(taken);
    const [late, judged] = await old(w, [{ sha: sha(1), posted: undefined, updated_at: T0 - HOUR }, { sha: sha(2), posted: undefined, conclusion: "infra", run_id: "r1", updated_at: T0 - HOUR }]);
    const turn = (value: string) => w.t.run(async (ctx: any) => {
      const row = await ctx.db.query("system_config").withIndex("by_key", (q: any) => q.eq("key", "job_queue_checks")).unique();
      if (row) await ctx.db.patch(row._id, { value });
      else await ctx.db.insert("system_config", { key: "job_queue_checks", value, updated_at: T0 });
    });
    await w.t.run((ctx: any) => ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha: sha(2), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", host: "h2", run_id: "castci-byhand", started_at: T0, updated_at: T0, jobs: [] }));
    await turn("off");
    expect(await w.check()).toEqual({ due: 0, posted: 0 });
    expect((await get(w, late)).posted).toBeUndefined();
    await turn("on");
    w.at(2);
    expect(await w.check()).toEqual({ due: 2, posted: 2 });
    for (const id of [late, judged]) expect(await get(w, id)).toMatchObject({ posted: { state: "success" } });
    expect(w.sent.map((s) => s.state)).toEqual(["success", "success"]);
    w.at(4);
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

test("a run by hand's verdict makes its commit's status due, so it reaches GitHub although its own post never started", async () => {
  const w = await world({ conclusion: "infra", run_id: "r1", mark_due_at: undefined, mark_tries: 9, mark_error: "old" });
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (() => 0) as any;
  try {
    const as = w.t.withIdentity({ subject: `${w.host}|session` });
    expect(await as.mutation(api.ciVerdicts.record, { repository: REPO, sha: SHA, name: "union-ci", run_kind: "main", host: "h2", run_id: "castci-byhand", started_at: T0, status: "completed", conclusion: "success", jobs: [] })).toMatchObject({ written: true });
    expect(await w.row()).toMatchObject({ mark_due_at: T0 + MARK_GRACE_MS });
    w.at(2);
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

describe("cast ci post", () => {
  const post = (w: Awaited<ReturnType<typeof world>>, who = w.host, sha = SHA) => w.t.withIdentity({ subject: `${who}|session` }).action(internal.ciPost.now, { repository: REPO, sha });

  test("posts the stored verdict within the call, before its grace is over, and settles it", async () => {
    const w = await world({ conclusion: "failure" });
    expect(await post(w)).toEqual({ repository: REPO, sha: SHA, posts: [{ run_kind: "main", posted: true, state: "failure" }] });
    expect(w.sent.map((s) => [s.context, s.state])).toEqual([["codecast/union-ci", "failure"]]);
    expect((await w.row()).mark_due_at).toBeUndefined();
    expect(await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  test("a run that is not over posts as pending, never as a pass", async () => {
    const w = await world({ status: "running", conclusion: undefined, host: "h1" });
    expect((await post(w)).posts).toEqual([{ run_kind: "main", posted: true, state: "pending" }]);
  });

  test("the main run and the landing run post beside each other", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => { const { _id, _creationTime, ...l } = await ctx.db.get(w.lease); await ctx.db.insert("ci_leases", { ...l, event: "pull_request", landing: "b", conclusion: "failure" }); });
    await post(w);
    expect(w.sent.map((s) => [s.context, s.state]).sort()).toEqual([["codecast/union-ci", "success"], ["codecast/union-ci-landing", "failure"]]);
  });

  test("a verdict recorded with no lease posts from its row", async () => {
    const w = await world();
    const sha = "cd".repeat(20);
    await w.t.run(async (ctx: any) => { await ctx.db.insert("commit_ci", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, sha, kind: "runner", name: "union-ci", status: "completed", conclusion: "success", started_at: T0, updated_at: T0 }); });
    expect((await post(w, w.host, sha)).posts).toEqual([{ run_kind: "main", posted: true, state: "success" }]);
  });

  test("a refusal is said and stays due; a commit with nothing stored posts nothing", async () => {
    const w = await world();
    w.github(async () => new Response("no", { status: 403 }));
    expect((await post(w)).posts).toEqual([{ run_kind: "main", posted: false, reason: expect.stringContaining("403") }]);
    expect((await w.row()).mark_due_at).toBe(T0 + MARK_GRACE_MS);
    w.sent.length = 0;
    expect((await post(w, w.host, "ef".repeat(20))).posts).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  test("only a member of the repository's team may post, and only a full sha", async () => {
    const w = await world();
    const stranger = await w.t.run(async (ctx: any) => await ctx.db.insert("users", { name: "Stranger", email: "s@else.dev" }));
    await expect(post(w, stranger)).rejects.toThrow("not a member");
    await expect(w.t.action(internal.ciPost.now, { repository: REPO, sha: SHA })).rejects.toThrow();
    await expect(post(w, w.host, SHA.slice(0, 10))).rejects.toThrow("40-character");
    expect(w.sent).toEqual([]);
  });
});
