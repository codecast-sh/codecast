// What a CI pool is shown when more waits than one answer holds, under convex-test: the repository lease holder's
// landing and main's newest commit always, at every limit, and how many wait in all. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { LEASE_TTL_MS } from "./ciLeases";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const HELD = "ab".repeat(20);
const MAIN = "cd".repeat(20);
const shaN = (n: number) => n.toString(16).padStart(40, "0");

async function world() {
  const t = convexTest(schema, allModules);
  const { host, team, old, holder } = await t.run(async (ctx: any) => {
    const host = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" });
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
    // The team the repository was routed to before: its rows still wait under the same repository name.
    const old = await ctx.db.insert("teams", { name: "Before", invite_code: "BEFORE12", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "member", joined_at: 1 });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team });
    await ctx.db.insert("ci_pools", { workspace: `team:${team}`, team_id: team, repository: REPO, branch: "main", lanes: ["linux"], last_host: "h1", registered_at: 1, updated_at: 1 });
    const holder = await ctx.db.insert("workflow_runs", { user_id: host, workspace: `team:${team}`, team_id: team, workflow_name: "change", status: "running", node_statuses: [], created_at: 1, updated_at: 1 });
    return { host, team, old, holder: String(holder) };
  });
  const as = t.withIdentity({ subject: `${host}|session` });
  /** `n` rows from sha `from` on, queued one tick apart from `at` on. */
  const queue = (n: number, o: { from?: number; at?: number; team?: Id<"teams">; row?: (i: number) => Record<string, unknown> } = {}) => t.run(async (ctx: any) => {
    const owner = o.team ?? team;
    for (let i = 0; i < n; i++) {
      const at = (o.at ?? 1000) + i;
      await ctx.db.insert("ci_leases", { workspace: `team:${owner}`, team_id: owner, repository: REPO, sha: shaN((o.from ?? 1) + i), lane: "linux", event: "pull_request", landing: `change/${i}`, status: "queued", attempts: 0, queued_at: at, updated_at: at, ...o.row?.(i) });
    }
  });
  const landing = (sha: string, at: number, run?: string) => queue(1, { at, row: () => ({ sha, landing: "change/held", ...(run ? { asked_run_id: run } : {}) }) });
  const main = (sha: string, at: number, extra: Record<string, unknown> = {}) => queue(1, { at, row: () => ({ sha, event: "push", landing: undefined, ...extra }) });
  const hold = () => as.mutation(api.repoLeases.lease, { repository: REPO, op: "take", token: "tok", holder: "h", run_id: holder });
  const pending = (limit?: number): Promise<any> => as.query(api.ciLeases.pending, { repository: REPO, lane: "linux", ...(limit === undefined ? {} : { limit }) });
  const shown = async (limit?: number): Promise<string[]> => (await pending(limit)).leases.map((l: any) => l.sha);
  return { t, as, team, old, holder, queue, landing, main, hold, pending, shown };
}

describe("250 landings waiting before main's commit and the lease holder's landing", () => {
  for (const limit of [200, 20, 2]) {
    test(`both are shown when a host asks for ${limit}, the rest oldest first`, async () => {
      const w = await world();
      await w.queue(250);
      await w.main(MAIN, 5000);
      await w.landing(HELD, 6000, w.holder);
      await w.hold();
      const answer = await w.pending(limit);
      expect(answer.leases.map((l: any) => l.sha)).toEqual([HELD, MAIN, ...Array.from({ length: limit - 2 }, (_, i) => shaN(i + 1))]);
      expect(answer.waiting).toEqual({ landing: { count: 251, at_least: false }, main: { count: 1, at_least: false }, more: true });
    });
  }

  test("asked for one, the holder's landing is it; asked for more than wait, everything is shown and nothing is said to be hidden", async () => {
    const w = await world();
    await w.queue(250);
    await w.main(MAIN, 5000);
    await w.landing(HELD, 6000, w.holder);
    await w.hold();
    expect(await w.shown(1)).toEqual([HELD]);
    const answer = await w.pending(300);
    expect(answer.leases.map((l: any) => l.sha)).toEqual([HELD, MAIN, ...Array.from({ length: 250 }, (_, i) => shaN(i + 1))]);
    expect([answer.more, answer.waiting.more]).toEqual([false, false]);
  });

  test("more than one read holds: the count says at least, and both still stand in the answer", async () => {
    const w = await world();
    await w.queue(520);
    await w.main(MAIN, 5000);
    await w.landing(HELD, 6000, w.holder);
    await w.hold();
    const answer = await w.pending(3);
    expect(answer.leases.map((l: any) => l.sha)).toEqual([HELD, MAIN, shaN(1)]);
    expect(answer.waiting.landing.at_least).toBe(true);
    expect(answer.waiting.landing.count).toBeGreaterThanOrEqual(500);
    expect(answer.more).toBe(true);
    // A list longer than the usual read reads as far as it was asked for.
    const whole = await w.pending(1000);
    expect(whole.leases.map((l: any) => l.sha)).toEqual([HELD, MAIN, ...Array.from({ length: 520 }, (_, i) => shaN(i + 1))]);
    expect(whole.waiting).toEqual({ landing: { count: 521, at_least: false }, main: { count: 1, at_least: false }, more: false });
  });

  test("nothing hidden: no more", async () => {
    const w = await world();
    await w.queue(3);
    await w.main(MAIN, 5000);
    expect((await w.pending(4)).waiting).toEqual({ landing: { count: 3, at_least: false }, main: { count: 1, at_least: false }, more: false });
    expect((await w.pending(3)).waiting.more).toBe(true);
  });
});

describe("which of main's commits is always shown", () => {
  test("the newest of many that name no commit before them, beside the oldest", async () => {
    const w = await world();
    await w.queue(5);
    await w.queue(120, { from: 1000, at: 2000, row: () => ({ event: "push", landing: undefined }) });
    expect(await w.shown(4)).toEqual([shaN(1000), shaN(1001), shaN(1002), shaN(1119)]);
    expect(await w.shown(2)).toEqual([shaN(1000), shaN(1119)]);
    expect((await w.shown(125)).slice(-5)).toEqual([1, 2, 3, 4, 5].map(shaN));
  });

  test("the head of a chain longer than one answer, and no commit under it", async () => {
    const w = await world();
    await w.queue(5);
    await w.queue(300, { from: 1000, at: 2000, row: (i) => ({ event: "push", landing: undefined, before: shaN(999 + i) }) });
    const answer = await w.pending(20);
    expect(answer.leases.map((l: any) => l.sha)).toEqual([shaN(1299), ...[1, 2, 3, 4, 5].map(shaN)]);
    expect(answer.waiting).toEqual({ landing: { count: 5, at_least: false }, main: { count: 1, at_least: false }, more: false });
    // The pool controller counts the same: one host for main, not one per commit.
    expect(await w.t.query(internal.ciLeases.demand, { repository: REPO })).toMatchObject([{ waiting: 6 }]);
  });

  test("none a widened run stands in for; the commit that lands after it is shown again", async () => {
    const w = await world();
    await w.queue(30);
    for (const [i, sha] of [1000, 1001, 1002].entries()) await w.main(shaN(sha), 2000 + i, { before: shaN(sha - 1) });
    await w.as.mutation(api.ciLeases.claim, { repository: REPO, sha: shaN(1002), lane: "linux", host: "h1", run_id: "r1" });
    expect(await w.shown(3)).toEqual([1, 2, 3].map(shaN));
    await w.main(MAIN, 9000, { before: shaN(1002) });
    expect(await w.shown(3)).toEqual([MAIN, shaN(1), shaN(2)]);
  });

  test("not an older one asked for again after it", async () => {
    const w = await world();
    await w.queue(30);
    await w.main(shaN(1000), 2000);
    await w.main(shaN(1001), 2500);
    await w.main(MAIN, 3000);
    await w.t.run(async (ctx: any) => {
      const row = (await ctx.db.query("ci_leases").collect()).find((r: any) => r.sha === shaN(1000));
      await ctx.db.patch(row._id, { queued_at: 4000 });
    });
    expect(await w.shown(2)).toEqual([shaN(1001), MAIN]);
  });

  test("the newest whose host died, beside a holder's landing whose host died", async () => {
    const w = await world();
    await w.queue(30);
    const dead = { status: "running", host: "h9", run_id: "r9", attempts: 1, claimed_at: 1, heartbeat_at: Date.now() - LEASE_TTL_MS - 1000 };
    await w.main(MAIN, 5000, dead);
    await w.queue(1, { at: 6000, row: () => ({ sha: HELD, asked_run_id: w.holder, ...dead }) });
    await w.hold();
    expect(await w.shown(2)).toEqual([HELD, MAIN]);
  });
});

test("rows left by the team the repository was routed to before hide nothing and are not counted", async () => {
  const w = await world();
  await w.queue(520, { team: w.old });
  await w.queue(520, { team: w.old, from: 2000, at: 8000, row: () => ({ event: "push", landing: undefined }) });
  await w.queue(3, { from: 5000, at: 6000 });
  await w.main(MAIN, 7000);
  const answer = await w.pending(3);
  expect(answer.leases.map((l: any) => l.sha)).toEqual([MAIN, shaN(5000), shaN(5001)]);
  expect(answer.waiting).toEqual({ landing: { count: 3, at_least: false }, main: { count: 1, at_least: false }, more: true });
  expect(await w.t.query(internal.ciLeases.demand, { repository: REPO })).toMatchObject([{ waiting: 4 }]);
});
