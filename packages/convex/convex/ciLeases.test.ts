// The CI pool's leases under convex-test: one host wins a sha, a dead holder's lease is taken over once its heartbeat
// is older than LEASE_TTL_MS, the old holder's heartbeat then says it lost the sha, and a finished sha is not run again
// unless asked; a member's request queues a run once, and show reads where it stands. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { LEASE_TTL_MS } from "./ciLeases";
import { BENCH_MS, NO_RUN_MS, POOL_RUNS_PER_HOST } from "@codecast/shared/contracts/ciQueue";
import { post, postLease } from "./ciStatus";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const SHA = "ab".repeat(20);
const SHA2 = "cd".repeat(20);

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const host = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" } as any);
    const outsider = await ctx.db.insert("users", { name: "Oz", email: "oz@other.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Other", invite_code: "OTHER123", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: outsider, team_id: other, role: "member", joined_at: 1 } as any);
    // The GitHub App on acme's account routes acme/app to the team.
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team } as any);
    return { host, outsider, team };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  return { t, ...ids, as };
}

const key = { repository: REPO, sha: SHA, lane: "linux" as const };

describe("coalescing queued main commits", () => {
  const s = (c: string) => c.repeat(40);
  const leases = (t: any) => t.run(async (ctx: any) => (await ctx.db.query("ci_leases").collect()).map((r: any) => [r.sha, r.status, r.conclusion ?? null]).sort());
  test("a host is offered only the newest of a queued chain; its run diffs from below the chain and supersedes it once it gives a verdict", async () => {
    const { t, as, host } = await setup();
    await as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "codecast-ci-1" });
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: s("1"), before: s("0") }, { sha: s("2"), before: s("1") }, { sha: s("3"), before: s("2") }] });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(pending.leases.map((l: any) => l.sha)).toEqual([s("3")]);
    // One run's worth of demand, so the controller wakes one host, not three.
    expect(await t.query(internal.ciLeases.demand, { repository: REPO })).toMatchObject([{ lane: "linux", waiting: 1 }]);
    const run = { repository: REPO, sha: s("3"), lane: "linux" as const, host: "codecast-ci-1", run_id: "run-3" };
    expect(await as(host).mutation(api.ciLeases.claim, run)).toMatchObject({ claimed: true, lease: { sha: s("3"), before: s("0") } });
    // Until the run judges the commit, the ones below stay queued, and no other host is offered or woken for them.
    expect(await leases(t)).toEqual([[s("1"), "queued", null], [s("2"), "queued", null], [s("3"), "running", null]]);
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases).toEqual([]);
    expect(await t.query(internal.ciLeases.demand, { repository: REPO })).toMatchObject([{ lane: "linux", waiting: 0, running: 1 }]);
    await as(host).mutation(api.ciLeases.finish, { ...run, conclusion: "failure" });
    expect(await leases(t)).toEqual([
      [s("1"), "done", `superseded by ${s("3").slice(0, 10)}`],
      [s("2"), "done", `superseded by ${s("3").slice(0, 10)}`],
      [s("3"), "done", "failure"],
    ]);
  });

  test("a queued push that is not on main, naming a queued main commit as its before, never costs that commit its run", async () => {
    const { t, as, host } = await setup();
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: s("1"), before: s("0") }] });
    // Any member's key can enqueue: an off-main sha on top of main's queued commit.
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: s("9"), before: s("1") }] });
    const off = { repository: REPO, sha: s("9"), lane: "linux" as const, host: "codecast-ci-1", run_id: "run-9" };
    await as(host).mutation(api.ciLeases.claim, off);
    // The host finds it is not on main and refuses it: main's commit is still queued and offered.
    await as(host).mutation(api.ciLeases.finish, { ...off, conclusion: "refused" });
    expect(await leases(t)).toEqual([[s("1"), "queued", null], [s("9"), "done", "refused"]]);
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases.map((l: any) => l.sha)).toEqual([s("1")]);
  });

  test("a commit below a running one is not superseded by it, and a pull request head is never", async () => {
    const { t, as, host } = await setup();
    await as(host).mutation(api.ciLeases.claim, { repository: REPO, sha: s("1"), lane: "linux", host: "codecast-ci-1", run_id: "run-1", before: s("0") });
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: s("2"), before: s("1") }] });
    await as(host).mutation(api.ciLeases.claim, { repository: REPO, sha: s("2"), lane: "linux", host: "codecast-ci-2", run_id: "run-2" });
    await as(host).mutation(api.ciLeases.finish, { repository: REPO, sha: s("2"), lane: "linux", host: "codecast-ci-2", run_id: "run-2", conclusion: "success" });
    const rows = await t.run((ctx) => ctx.db.query("ci_leases").collect());
    expect(rows.map((r) => [r.sha, r.status, r.before]).sort()).toEqual([[s("1"), "running", s("0")], [s("2"), "done", s("1")]]);
  });
});

describe("waking codecast's own pool", () => {
  const scheduled = (t: any) => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).map((f: any) => f.name));
  test("a commit queued for codecast's pool wakes a host now; another repository's pool and a known commit do not", async () => {
    const { t, as, host, team } = await setup();
    await t.run((ctx) => ctx.db.insert("github_app_installations", { installation_id: 2, account_login: "codecast-sh", account_type: "Organization", team_id: team } as any));
    const OWN = "codecast-sh/codecast";
    for (const repository of [REPO, OWN]) await as(host).mutation(api.ciLeases.registerPool, { repository, branch: "main", lanes: ["linux"], host: "codecast-ci-1" });
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }] });
    expect((await scheduled(t)).filter((n: string) => n.includes("ciPool"))).toEqual([]);
    await as(host).mutation(api.ciLeases.enqueue, { repository: OWN, lane: "linux", commits: [{ sha: SHA }] });
    await as(host).mutation(api.ciLeases.enqueue, { repository: OWN, lane: "linux", commits: [{ sha: SHA }] });
    expect((await scheduled(t)).filter((n: string) => n.includes("ciPool"))).toHaveLength(1);
  });
});

describe("a run lost with its host", () => {
  test("a run that ends infra on its own host closes its runner row, and leaves another run's row alone", async () => {
    const { t, as, host, team } = await setup();
    const run = { ...key, host: "codecast-ci-2", run_id: "b8d2e3169ac1-mxpzrch8" };
    await as(host).mutation(api.ciLeases.claim, run);
    const row = (run_id: string) => ({ workspace: `team:${team}`, team_id: team, repository: REPO, sha: SHA, name: "codecast-ci", kind: "runner", host: "codecast-ci-2", run_kind: "main", run_id, status: "in_progress", started_at: 1, updated_at: 1 } as any);
    await t.run(async (ctx) => { await ctx.db.insert("commit_ci", row(`castci-${run.run_id}`)); await ctx.db.insert("commit_ci", { ...row("castci-other"), sha: SHA2 }); });
    await as(host).mutation(api.ciLeases.finish, { ...run, conclusion: "infra" });
    const rows = await t.run((ctx) => ctx.db.query("commit_ci").collect());
    expect(rows.map((r) => [r.run_id, r.status, r.conclusion ?? null]).sort()).toEqual([["castci-b8d2e3169ac1-mxpzrch8", "completed", "infra"], ["castci-other", "in_progress", null]]);
  });

  test("the controller seeing the host stopped queues its run again at once and ends its runner row infra", async () => {
    const { t, as, host, team } = await setup();
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-a" });
    await as(host).mutation(api.ciLeases.claim, { ...key, sha: SHA2, host: "codecast-ci-1", run_id: "run-b" });
    await t.run((ctx) => ctx.db.insert("commit_ci", { workspace: `team:${team}`, team_id: team, repository: REPO, sha: SHA, name: "codecast-ci", kind: "runner", host: "codecast-ci-2", run_kind: "main", status: "in_progress", started_at: 1, updated_at: 1 } as any));
    // Heartbeats are fresh: without the controller the lease would wait out LEASE_TTL_MS.
    expect(await t.mutation(internal.ciLeases.requeueHostLeases, { repository: REPO, hosts: ["codecast-ci-2"] })).toEqual({ requeued: 1, abandoned: 0, rows: 1 });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(pending.leases).toMatchObject([{ sha: SHA, status: "queued", taken_from: { host: "codecast-ci-2", run_id: "run-a" } }]);
    expect(pending.running).toMatchObject([{ sha: SHA2, host: "codecast-ci-1" }]);
    const row = await t.run(async (ctx) => (await ctx.db.query("commit_ci").collect())[0]!);
    expect([row.status, row.conclusion]).toEqual(["completed", "infra"]);
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-c" })).toMatchObject({ claimed: true, lease: { host: "codecast-ci-1", attempts: 2 } });
  });
});

describe("claiming a commit's CI", () => {
  test("of two hosts asking for one sha, the first wins and the second is told who holds it", async () => {
    const { as, host } = await setup();
    const a = await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" });
    const b = await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b" });
    expect(a).toMatchObject({ claimed: true, lease: { host: "codecast-ci-1", status: "running", attempts: 1 } });
    expect(b).toMatchObject({ claimed: false, reason: "held", lease: { host: "codecast-ci-1" } });
    // The holder asking again (a retried request) still holds it.
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toMatchObject({ claimed: true });
  });

  test("a holder that stops heartbeating loses the sha to the next host, and its own heartbeat then says so", async () => {
    const { t, as, host } = await setup();
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" });
    expect(await as(host).mutation(api.ciLeases.heartbeat, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toEqual({ held: true, holder: "codecast-ci-1" });
    // codecast-ci-1 dies: its last heartbeat ages past the TTL.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("ci_leases").collect())[0]!;
      await ctx.db.patch(row._id, { heartbeat_at: Date.now() - LEASE_TTL_MS - 1000 });
    });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(pending.leases).toMatchObject([{ sha: SHA, expired: true, host: "codecast-ci-1" }]);
    const b = await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b" });
    expect(b).toMatchObject({ claimed: true, took_over: "codecast-ci-1", lease: { host: "codecast-ci-2", attempts: 2, taken_from: { host: "codecast-ci-1", run_id: "run-a" } } });
    expect(await as(host).mutation(api.ciLeases.heartbeat, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toEqual({ held: false, holder: "codecast-ci-2" });
    expect(await as(host).mutation(api.ciLeases.finish, { ...key, host: "codecast-ci-1", run_id: "run-a", conclusion: "success" })).toMatchObject({ finished: false });
  });

  test("a finished sha is not claimed again unless asked; a released one goes back on the queue", async () => {
    const { as, host } = await setup();
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" });
    expect(await as(host).mutation(api.ciLeases.finish, { ...key, host: "codecast-ci-1", run_id: "run-a", conclusion: "failure" })).toMatchObject({ finished: true });
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b" })).toMatchObject({ claimed: false, reason: "done", lease: { conclusion: "failure" } });
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-2", run_id: "run-b", again: true })).toMatchObject({ claimed: true, lease: { attempts: 2, conclusion: null } });
    expect(await as(host).mutation(api.ciLeases.release, { ...key, host: "codecast-ci-2", run_id: "run-b" })).toEqual({ released: true });
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases).toMatchObject([{ sha: SHA, status: "queued", host: null }]);
  });

  test("enqueue is idempotent and pending lists the queue oldest first, per lane", async () => {
    const { as, host } = await setup();
    // Two commits that are not one chain (a chain's older commits wait for its head: coalescing, above).
    const other = "ef".repeat(20);
    expect(await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }, { sha: SHA2, before: other }] })).toEqual({ added: 2 });
    expect(await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }] })).toEqual({ added: 0 });
    const p = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(p.leases.map((l) => [l.sha, l.before])).toEqual([[SHA, null], [SHA2, other]]);
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "darwin" })).leases).toEqual([]);
  });

  test("a sha whose run died three times ends as infra instead of being taken over again", async () => {
    const { t, as, host } = await setup();
    const age = () => t.run(async (ctx) => {
      const row = (await ctx.db.query("ci_leases").collect())[0]!;
      await ctx.db.patch(row._id, { heartbeat_at: Date.now() - LEASE_TTL_MS - 1000 });
    });
    for (const n of [1, 2, 3]) {
      expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: `codecast-ci-${n}`, run_id: `run-${n}` })).toMatchObject({ claimed: true, lease: { attempts: n } });
      await age();
    }
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-4", run_id: "run-4" })).toMatchObject({ claimed: false, reason: "abandoned", lease: { status: "done", conclusion: "infra" } });
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases).toEqual([]);
  });

  test("only the repository's team claims its shas", async () => {
    const { as, outsider } = await setup();
    await expect(as(outsider).mutation(api.ciLeases.claim, { ...key, host: "evil", run_id: "x" })).rejects.toThrow("belongs to a team you are not a member of");
  });
  test("a member's key cannot queue or claim a pull request run: only GitHub's webhook queues one, and it refuses forks", async () => {
    const { as, host } = await setup();
    await expect(as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }], event: "pull_request" })).rejects.toThrow("Only GitHub's webhook queues a pull request head");
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, event: "pull_request", host: "codecast-ci-1", run_id: "run-a" })).toEqual({ claimed: false, reason: "not_queued", lease: null });
    // A push needs no queue row first: a host may claim the commit it saw land.
    expect(await as(host).mutation(api.ciLeases.claim, { ...key, host: "codecast-ci-1", run_id: "run-a" })).toMatchObject({ claimed: true });
  });
});

describe("asking for a run (cast ci request)", () => {
  test("a member queues a main or landing run once; the host claims it; show reads requested, in_progress, then completed", async () => {
    const { t, as, host } = await setup();
    const show = async () => (await as(host).query(api.ciVerdicts.show, { repository: REPO, sha: SHA.slice(0, 10) })).requests;
    expect(await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "ana/feature" })).toMatchObject({ requested: true, status: "requested", lease: { event: "pull_request", landing: "ana/feature", lane: "linux" } });
    expect(await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "ana/feature" })).toMatchObject({ requested: false, status: "requested" });
    expect(await show()).toMatchObject([{ run_kind: "landing", landing: "ana/feature", status: "requested", attempts: 0 }]);
    const lk = { ...key, event: "pull_request" as const, host: "union-ci-1", run_id: "run-a" };
    expect(await as(host).mutation(api.ciLeases.claim, lk)).toMatchObject({ claimed: true, lease: { landing: "ana/feature" } });
    expect(await show()).toMatchObject([{ status: "in_progress", host: "union-ci-1", attempts: 1 }]);
    await as(host).mutation(api.ciLeases.finish, { ...lk, conclusion: "failure" });
    expect(await show()).toMatchObject([{ status: "completed", conclusion: "failure" }]);
    // Asked again without --again: the finished run stands. With it: queued afresh, for any host.
    expect(await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "ana/feature" })).toMatchObject({ requested: false, status: "completed", conclusion: "failure" });
    expect(await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "ana/feature", again: true })).toMatchObject({ requested: true, status: "requested", lease: { attempts: 0, host: null, conclusion: null } });
    // A main run of the same sha is its own lease.
    expect(await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA })).toMatchObject({ requested: true, lease: { event: "push", landing: null } });
    expect((await show()).map((r: any) => r.run_kind).sort()).toEqual(["landing", "main"]);
    // A run that died three times reads as infra before any claim marks it.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("ci_leases").collect()).find((r) => r.event === "push")!;
      await ctx.db.patch(row._id, { status: "running", host: "union-ci-1", run_id: "run-z", attempts: 3, heartbeat_at: Date.now() - LEASE_TTL_MS - 1000 });
    });
    expect((await show()).find((r: any) => r.run_kind === "main")).toMatchObject({ status: "completed", conclusion: "infra" });
  });

  test("only the repository's team may ask, and only by full sha and a branch name", async () => {
    const { as, host, outsider } = await setup();
    await expect(as(outsider).mutation(api.ciLeases.request, { repository: REPO, sha: SHA })).rejects.toThrow("belongs to a team you are not a member of");
    await expect(as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA.slice(0, 12) })).rejects.toThrow("not a full 40-character commit sha");
    await expect(as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "a b; rm" })).rejects.toThrow("is not a branch name");
  });
});

describe("queueing from GitHub's webhooks, while every pool host sleeps", () => {
  const C1 = "11".repeat(20), C2 = "22".repeat(20), C3 = "33".repeat(20), PRHEAD = "44".repeat(20);
  async function pooled() {
    const w = await setup();
    let n = 0;
    const deliver = (event_type: string, payload: Record<string, unknown>, action?: string) =>
      w.t.mutation(internal.githubWebhooks.storeWebhookEvent, { delivery_id: `d-${++n}`, event_type, ...(action ? { action } : {}), payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "ana" }, ...payload }) });
    const leases = () => w.t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).map((r) => [r.sha, r.lane, r.event, r.status, r.before ?? null, r.landing ?? null]));
    return { ...w, deliver, leases };
  }
  const push = (before: string, commits: string[], extra: Record<string, unknown> = {}) => ({ ref: "refs/heads/main", before, after: commits[commits.length - 1], commits: commits.map((id) => ({ id, message: id.slice(0, 4), distinct: true })), ...extra });

  test("provisioning registers a pool that never woke, and the next push queues for it", async () => {
    const w = await pooled();
    expect(await w.t.mutation(internal.ciLeases.registerPoolInternal, { repository: "Acme/App", lanes: ["linux"], host: "codecast-ci-1" })).toEqual({ registered: true, lanes: ["linux"] });
    await w.deliver("push", push(SHA, [C1]));
    expect(await w.leases()).toEqual([[C1, "linux", "push", "queued", SHA, null]]);
    // A later host registration adds its lane to the same row.
    await w.as(w.host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["darwin"], host: "codecast-mac-1" });
    expect(await w.t.run(async (ctx) => (await ctx.db.query("ci_pools").collect()).map((p) => [p.repository, p.lanes]))).toEqual([[REPO, ["darwin", "linux"]]]);
    await expect(w.t.mutation(internal.ciLeases.registerPoolInternal, { repository: "nobody/app", lanes: ["linux"], host: "h" })).rejects.toThrow("No codecast team has the GitHub App");
    const other = await w.t.run((ctx) => ctx.db.insert("teams", { name: "Elsewhere", invite_code: "ELSE1234", created_at: 1 } as any));
    await expect(w.t.mutation(internal.ciLeases.registerPoolInternal, { repository: REPO, lanes: ["linux"], host: "h", team_id: other })).rejects.toThrow("routed to another team");
  });

  test("a repository without a pool queues nothing", async () => {
    const w = await pooled();
    await w.deliver("push", push(SHA, [C1]));
    expect(await w.leases()).toEqual([]);
  });

  test("a push to the pool's branch queues each commit on each lane; the tick's later enqueue of the same commits adds none", async () => {
    const w = await pooled();
    await w.as(w.host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux", "darwin"], host: "codecast-ci-1" });
    await w.deliver("push", push(SHA, [C1, C2]));
    expect((await w.leases()).sort()).toEqual([
      [C1, "darwin", "push", "queued", SHA, null], [C1, "linux", "push", "queued", SHA, null],
      [C2, "darwin", "push", "queued", C1, null], [C2, "linux", "push", "queued", C1, null],
    ]);
    expect(await w.as(w.host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: C1, before: SHA }, { sha: C2, before: C1 }] })).toEqual({ added: 0 });
    // A redelivery of the same push is stored once and queues nothing new either.
    await w.deliver("push", push(SHA, [C1, C2]));
    expect(await w.leases()).toHaveLength(4);
  });

  test("another branch, a tag, a deletion queue nothing; a forced push queues its head with no base", async () => {
    const w = await pooled();
    await w.as(w.host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "codecast-ci-1" });
    await w.deliver("push", { ...push(SHA, [C1]), ref: "refs/heads/feature" });
    await w.deliver("push", { ...push(SHA, [C1]), ref: "refs/tags/v1" });
    await w.deliver("push", { ref: "refs/heads/main", before: SHA, after: "0".repeat(40), deleted: true, commits: [] });
    expect(await w.leases()).toEqual([]);
    await w.deliver("push", push(SHA, [C2, C3], { forced: true }));
    expect(await w.leases()).toEqual([[C3, "linux", "push", "queued", null, null]]);
  });

  test("a pull request's head is queued as its own run (opened, synchronize), never a fork's, and the demand counts it", async () => {
    const w = await pooled();
    await w.as(w.host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "codecast-ci-1" });
    const pr = (sha: string, headRepo = REPO) => ({ pull_request: { number: 7, base: { ref: "main" }, head: { sha, ref: "ana/feature", repo: { full_name: headRepo } } } });
    await w.deliver("pull_request", pr(PRHEAD), "opened");
    await w.deliver("pull_request", pr(C1, "mallory/app"), "opened");
    await w.deliver("pull_request", pr(PRHEAD), "labeled");
    // The same sha pushed to main later is a separate run.
    await w.deliver("pull_request", pr(C3), "synchronize");
    await w.deliver("push", push(SHA, [C3]));
    expect(await w.leases()).toEqual([
      [PRHEAD, "linux", "pull_request", "queued", null, "ana/feature"],
      [C3, "linux", "pull_request", "queued", null, "ana/feature"],
      [C3, "linux", "push", "queued", SHA, null],
    ]);
    const claim = await w.as(w.host).mutation(api.ciLeases.claim, { repository: REPO, sha: C3, lane: "linux", event: "pull_request", host: "codecast-ci-1", run_id: "r1" });
    expect(claim).toMatchObject({ claimed: true, lease: { event: "pull_request", landing: "ana/feature" } });
    const demand = await w.t.query(internal.ciLeases.demand, {});
    expect(demand).toEqual([{ repository: REPO, team_id: w.team, lane: "linux", waiting: 2, running: 1, oldest_queued_at: expect.any(Number), landing_since: expect.any(Number), busy_hosts: ["codecast-ci-1"] }]);
  });
});

describe("a lease's GitHub status", () => {
  test("a landing run that fails on a sha main already passed posts beside the main verdict, never over it", async () => {
    const { t, as, host } = await setup();
    await t.run(async (ctx) => { for (const i of await ctx.db.query("github_app_installations").collect()) await ctx.db.patch(i._id, { repository_selection: "all" } as any); });
    await as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "union-line-3", name: "union-ci" });
    // GitHub as its readers see it: the newest status under each context.
    const github = new Map<string, { state: string; description: string }>();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: any) => { const b = JSON.parse(init.body); github.set(b.context, { state: b.state, description: b.description }); return new Response("{}", { status: 201 }); }) as any;
    // The real handlers over this deployment's rows; only the App's token is stood in for.
    const actx = { runQuery: async (ref: any, args: any) => (getFunctionName(ref) === "githubApp:getCachedToken" ? { token: "ghs_test", expires_at: Date.now() + 3_600_000, permissions: { statuses: "write" } } : t.query(ref, args)), runMutation: (ref: any, args: any) => t.mutation(ref, args) } as any;
    const postAll = async () => {
      const leases = await t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).sort((a, b) => a.updated_at - b.updated_at));
      for (const l of leases) await (postLease as any)._handler(actx, { lease_id: l._id });
    };
    const record = (run_kind: "main" | "landing", conclusion: "success" | "failure", started_at: number) => as(host).mutation(api.ciVerdicts.record, {
      repository: REPO, sha: SHA, name: "union-ci", run_kind, host: "union-line-3", run_id: `run-${run_kind}`, started_at, status: "completed", conclusion,
      jobs: [{ name: "test", conclusion, counts: true, seconds: 1, failing: [] }],
    });
    try {
      // Main passes: its lease finishes and its verdict is recorded.
      const mk = { ...key, host: "union-line-3", run_id: "run-main" };
      await as(host).mutation(api.ciLeases.claim, mk);
      await as(host).mutation(api.ciLeases.finish, { ...mk, conclusion: "success" });
      await record("main", "success", Date.now() - 60_000);
      await postAll();
      expect(github.get("codecast/union-ci")).toEqual({ state: "success", description: "union-ci passed" });
      // Hours later Land asks for a landing run of the same sha, and a host refuses it.
      await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "ana/feature" });
      const lk = { ...key, event: "pull_request" as const, host: "union-line-4", run_id: "run-landing" };
      await as(host).mutation(api.ciLeases.claim, lk);
      await as(host).mutation(api.ciLeases.finish, { ...lk, conclusion: "refused" });
      await postAll();
      expect(github.get("codecast/union-ci-landing")).toEqual({ state: "error", description: "union-ci landing run refused to run this commit" });
      // Asked again, the landing run fails.
      await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "ana/feature", again: true });
      await as(host).mutation(api.ciLeases.claim, { ...lk, run_id: "run-landing-2" });
      await as(host).mutation(api.ciLeases.finish, { ...lk, run_id: "run-landing-2", conclusion: "failure" });
      await record("landing", "failure", Date.now());
      await (post as any)._handler(actx, { team_id: (await t.run(async (ctx) => (await ctx.db.query("teams").first())!._id)), user_id: host, repository: REPO, sha: SHA, name: "union-ci", run_kind: "landing" });
      await postAll();
      expect(github.get("codecast/union-ci-landing")).toEqual({ state: "failure", description: "union-ci landing run failed: test" });
      // The main verdict stands, on GitHub and in codecast's own record, which codecast's deploys read.
      expect(github.get("codecast/union-ci")).toEqual({ state: "success", description: "union-ci passed" });
      const runs = (await as(host).query(api.ciVerdicts.show, { repository: REPO, sha: SHA })).runs.filter((r: any) => r.kind === "runner");
      expect(runs.map((r: any) => [r.run_kind, r.conclusion]).sort()).toEqual([["landing", "failure"], ["main", "success"]]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });


  test("a pool keeps its runner's name, and a queued lease is read for posting with that name and the App's installation", async () => {
    const { t, as, host } = await setup();
    // A token is minted only from an installation that covers the repository: acme's covers all of its repositories.
    await t.run(async (ctx) => { for (const i of await ctx.db.query("github_app_installations").collect()) await ctx.db.patch(i._id, { repository_selection: "all" } as any); });
    await as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "union-line-3", name: "union-ci" });
    await as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "union-line-4" });
    await expect(as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "h", name: " " })).rejects.toThrow(/not a runner name/);
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA }] });
    const { lease, scheduled } = await t.run(async (ctx) => ({
      lease: (await ctx.db.query("ci_leases").collect())[0],
      scheduled: (await ctx.db.system.query("_scheduled_functions").collect()).map((f: any) => f.name),
    }));
    expect(scheduled).toContain("ciStatus:postLease");
    const read = await t.query(internal.ciStatus.leaseForPost, { lease_id: lease._id });
    expect(read).toMatchObject({ name: "union-ci", installation_id: 1, lease: { status: "queued", sha: SHA } });
  });

  test("every change of a lease schedules its post: claim, finish and release each add one", async () => {
    const { t, as, host } = await setup();
    const count = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name === "ciStatus:postLease").length);
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "h1", run_id: "r1" });
    expect(await count()).toBe(1);
    await as(host).mutation(api.ciLeases.release, { ...key, host: "h1", run_id: "r1" });
    expect(await count()).toBe(2);
    await as(host).mutation(api.ciLeases.claim, { ...key, host: "h2", run_id: "r2" });
    await as(host).mutation(api.ciLeases.finish, { ...key, host: "h2", run_id: "r2", conclusion: "not_triggered" });
    expect(await count()).toBe(4);
  });
});

describe("the order of what waits, and the landing gate", () => {
  const shaN = (n: number) => n.toString(16).padStart(40, "0");
  /** Flow runs in the team, as a Merge station's lease names its run. */
  const runs = (t: any, host: Id<"users">, team: Id<"teams">, n: number): Promise<string[]> => t.run(async (ctx: any) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await ctx.db.insert("workflow_runs", { user_id: host, workspace: `team:${team}`, team_id: team, workflow_name: "change", status: "running", node_statuses: [], created_at: 1, updated_at: 1 } as any));
    return ids;
  });

  test("a landing is offered even behind more queued main commits than one read takes, which need one run", async () => {
    const { as, host } = await setup();
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: Array.from({ length: 30 }, (_, i) => ({ sha: shaN(i + 1), before: shaN(i) })) });
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "land/run-1" });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux", limit: 5 });
    expect(pending.leases.map((l: any) => l.event)).toEqual(["push", "pull_request"]);
    expect(pending.leases[1]).toMatchObject({ sha: SHA, landing: "land/run-1" });
  });

  // 2026-12-29: 200 waiting landings hid Union's main commit from every host for ten minutes, and the landings past the
  // 200th from every host until older ones ended.
  test("more waiting landings than were asked for hide neither the holder's landing nor main's commit", async () => {
    const { t, as, host, team } = await setup();
    const [holderRun] = await runs(t, host, team, 1);
    await t.run(async (ctx) => {
      for (let i = 1; i <= 201; i++) await ctx.db.insert("ci_leases", { workspace: `team:${team}`, repository: REPO, sha: shaN(i), lane: "linux", event: "pull_request", landing: `codecast/w${i}`, status: "queued", attempts: 0, queued_at: i, updated_at: i } as any);
    });
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA2 }] });
    const list = (limit: number) => as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux", limit });
    const shas = async (limit: number) => (await list(limit)).leases.map((l: any) => l.sha);
    // Union's dispatcher asks for 300 and gets every one; an answer that leaves some out says so.
    const all = await list(300);
    expect(all.leases.map((l: any) => l.sha)).toEqual([SHA2, ...Array.from({ length: 201 }, (_, i) => shaN(i + 1))]);
    expect(all.more).toBe(false);
    expect((await list(200)).more).toBe(true);
    // 20 is what codecast's own hosts ask for.
    for (const limit of [200, 20]) expect(await shas(limit)).toEqual([SHA2, ...Array.from({ length: limit - 1 }, (_, i) => shaN(i + 1))]);
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "codecast/held", run_id: holderRun });
    await as(host).mutation(api.repoLeases.lease, { repository: REPO, op: "take", token: "tok", holder: "h", run_id: holderRun });
    for (const limit of [200, 20]) expect(await shas(limit)).toEqual([SHA, SHA2, ...Array.from({ length: limit - 2 }, (_, i) => shaN(i + 1))]);
  });

  test("the repository lease holder's landing and probes are offered before older landings of runs still waiting for the lease", async () => {
    const { t, as, host, team } = await setup();
    const [WAITER, HOLDER, PROBE] = [shaN(0xa), shaN(0xb), shaN(0xc)];
    const [waiterRun, holderRun] = await runs(t, host, team, 2);
    // A run waiting in the lease line asked for its pre-lease CI first; the holder asked later for its landing and a
    // batch probe (Union's 2026-12-20 stall: the holder's landing waited 16 min behind waiters' runs).
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: WAITER, landing: "codecast/waiting", run_id: waiterRun });
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: HOLDER, landing: "status-plane-batch-5", run_id: holderRun });
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: PROBE, landing: "line-batch/2/status-plane-batch-5", run_id: holderRun });
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA2 }] });
    await t.run(async (ctx) => {
      for (const [i, sha] of [WAITER, SHA2, HOLDER, PROBE].entries()) {
        const row = (await ctx.db.query("ci_leases").collect()).find((r) => r.sha === sha)!;
        await ctx.db.patch(row._id, { queued_at: 1000 + i });
      }
    });
    const order = async () => (await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases.map((l: any) => l.sha);
    // No lease held: main, then landings oldest first.
    expect(await order()).toEqual([SHA2, WAITER, HOLDER, PROBE]);
    await as(host).mutation(api.repoLeases.lease, { repository: REPO, op: "take", token: "tok-holder", holder: "the holder", run_id: holderRun });
    expect(await order()).toEqual([HOLDER, PROBE, SHA2, WAITER]);
    // Once it lets go, no landing is first by right.
    await as(host).mutation(api.repoLeases.lease, { repository: REPO, op: "release", token: "tok-holder", run_id: holderRun });
    expect(await order()).toEqual([SHA2, WAITER, HOLDER, PROBE]);
  });

  test("a red batch's split runs end once another run has the repository's turn, running or queued", async () => {
    const { t, as, host, team } = await setup();
    const me = as(host);
    const [gone, next] = await runs(t, host, team, 2);
    const [RUNNING, QUEUED, OWN] = [shaN(0xd), shaN(0xe), shaN(0xf)];
    const lease = (sha: string) => ({ repository: REPO, sha, lane: "linux" as const, event: "pull_request" as const, host: "ci-1", run_id: `${sha.slice(0, 12)}-a` });
    const turn = (op: "take" | "release", run: string) => me.mutation(api.repoLeases.lease, { repository: REPO, op, token: `tok-${run}`, holder: "a landing", run_id: run });
    const row = (sha: string) => t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).find((r) => r.sha === sha)!);
    await turn("take", gone);
    await me.mutation(api.ciLeases.request, { repository: REPO, sha: RUNNING, landing: `land-probe/${gone}/1`, run_id: gone });
    await me.mutation(api.ciLeases.request, { repository: REPO, sha: QUEUED, landing: `land-probe/${gone}/2`, run_id: gone });
    await me.mutation(api.ciLeases.request, { repository: REPO, sha: OWN, landing: `land/${gone}`, run_id: gone });
    for (const sha of [RUNNING, OWN]) expect(await me.mutation(api.ciLeases.claim, lease(sha))).toMatchObject({ claimed: true });
    expect(await me.mutation(api.ciLeases.heartbeat, lease(RUNNING))).toMatchObject({ held: true });
    // Between two turns nobody holds it, and the landing may still come back.
    await turn("release", gone);
    expect(await me.mutation(api.ciLeases.heartbeat, lease(RUNNING))).toMatchObject({ held: true });
    await turn("take", next);
    expect(await me.mutation(api.ciLeases.heartbeat, lease(RUNNING))).toEqual({ held: false, holder: null });
    expect(await me.mutation(api.ciLeases.claim, lease(QUEUED))).toMatchObject({ claimed: false, reason: "done" });
    for (const sha of [RUNNING, QUEUED]) expect(await row(sha)).toMatchObject({ status: "done", conclusion: "superseded: its landing lost the repository's turn", closed_unrun: true });
    // Its whole batch's own run is judged as before: a verdict there still counts.
    expect(await me.mutation(api.ciLeases.heartbeat, lease(OWN))).toMatchObject({ held: true });
  });

  test("the holder's landing is offered first behind more older landings than one read takes", async () => {
    const { t, as, host, team } = await setup();
    const [holderRun] = await runs(t, host, team, 1);
    for (let i = 1; i <= 12; i++) await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: shaN(i), landing: `codecast/w${i}` });
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "codecast/held", run_id: holderRun });
    await as(host).mutation(api.repoLeases.lease, { repository: REPO, op: "take", token: "tok", holder: "h", run_id: holderRun });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux", limit: 3 });
    expect(pending.leases.map((l: any) => l.sha)).toEqual([SHA, shaN(1), shaN(2)]);
  });

  test("a queued landing a second run asks for is that run's from then on, under the branch it named", async () => {
    const { t, as, host, team } = await setup();
    const [runA, runB] = await runs(t, host, team, 2);
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "codecast/a", run_id: runA });
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA2, landing: "codecast/b", run_id: runB });
    await as(host).mutation(api.repoLeases.lease, { repository: REPO, op: "take", token: "tok-b", holder: "b", run_id: runB });
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases.map((l: any) => l.sha)).toEqual([SHA2, SHA]);
    // The holder's batch stacks run-a's landing commit as its first probe and asks for it.
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "line-batch/1/codecast/b", run_id: runB });
    expect((await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases.map((l: any) => [l.sha, l.asked_run_id, l.landing])).toEqual([[SHA, runB, "line-batch/1/codecast/b"], [SHA2, runB, "codecast/b"]]);
    // A host has it: the run goes on under the branch it was started with.
    await as(host).mutation(api.ciLeases.claim, { ...key, event: "pull_request", host: "union-ci-1", run_id: "run-1" });
    expect(await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "line-batch/2/codecast/b", run_id: runB })).toMatchObject({ requested: false, status: "in_progress", lease: { landing: "line-batch/1/codecast/b" } });
  });

  test("a landing whose host died is offered again, after a queued main commit", async () => {
    const { t, as, host } = await setup();
    await as(host).mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: SHA2 }] });
    await as(host).mutation(api.ciLeases.request, { repository: REPO, sha: SHA, landing: "land/run-1" });
    await as(host).mutation(api.ciLeases.claim, { ...key, event: "pull_request", host: "h1", run_id: "r1" });
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("ci_leases").collect()).find((r) => r.event === "pull_request")!;
      await ctx.db.patch(row._id, { heartbeat_at: Date.now() - LEASE_TTL_MS - 1000 });
    });
    const pending = await as(host).query(api.ciLeases.pending, { repository: REPO, lane: "linux" });
    expect(pending.leases.map((l: any) => [l.sha, l.expired])).toEqual([[SHA2, false], [SHA, true]]);
  });

  test("the gate reads off until a member switches it on, and off again; a repository with no pool or team reads off", async () => {
    const { as, host, outsider } = await setup();
    expect(await as(host).mutation(api.ciLeases.gate, { repository: REPO })).toMatchObject({ on: false });
    await expect(as(host).mutation(api.ciLeases.gate, { repository: REPO, on: true })).rejects.toThrow(/no CI pool/);
    await as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "ci-1", name: "acme-ci" });
    expect(await as(host).mutation(api.ciLeases.gate, { repository: REPO, on: true })).toMatchObject({ on: true, name: "acme-ci", by: "CI host" });
    expect(await as(host).mutation(api.ciLeases.gate, { repository: REPO })).toMatchObject({ on: true });
    // The pool's own registration keeps the switch.
    await as(host).mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes: ["linux"], host: "ci-2" });
    expect(await as(host).mutation(api.ciLeases.gate, { repository: REPO })).toMatchObject({ on: true });
    expect(await as(host).mutation(api.ciLeases.gate, { repository: REPO, on: false })).toMatchObject({ on: false });
    // Someone outside the team, or a repository no team holds, reads off and cannot switch it.
    expect(await as(outsider).mutation(api.ciLeases.gate, { repository: REPO })).toMatchObject({ on: false });
    await expect(as(outsider).mutation(api.ciLeases.gate, { repository: REPO, on: true })).rejects.toThrow();
    expect(await as(host).mutation(api.ciLeases.gate, { repository: "nobody/repo" })).toMatchObject({ on: false });
  });
});

// 2026-12-29: codecast-ci-od-1 held three landings for up to 14 minutes, its heartbeat alive, with one run to show.
describe("a host of a pool that holds its hosts to their runs", () => {
  const OURS = "codecast-sh/codecast";
  const world = async () => {
    const w = await setup();
    await w.t.run(async (ctx) => { await ctx.db.insert("github_app_installations", { installation_id: 2, account_login: "codecast-sh", account_type: "Organization", team_id: w.team } as any); });
    const me = w.as(w.host);
    for (const repository of [OURS, REPO]) await me.mutation(api.ciLeases.registerPool, { repository, branch: "main", lanes: ["linux"], host: "h1", name: "ci" });
    const lease = (repository: string, sha: string, host: string) => ({ repository, sha, lane: "linux" as const, event: "pull_request" as const, host, run_id: `${sha.slice(0, 12)}-${host}` });
    const ask = (repository: string, sha: string) => me.mutation(api.ciLeases.request, { repository, sha, landing: "land/x" });
    return {
      ...w, ask,
      claim: (sha: string, host: string, repository = OURS) => me.mutation(api.ciLeases.claim, lease(repository, sha, host)),
      beat: (sha: string, host: string, repository = OURS) => me.mutation(api.ciLeases.heartbeat, lease(repository, sha, host)),
      show: (sha: string, host: string, done?: "success") => me.mutation(api.ciVerdicts.record, { repository: OURS, sha, name: "ci", run_kind: "landing", host, run_id: `castci-${sha.slice(0, 12)}-${host}`, started_at: Date.now(), ...(done ? { status: "completed" as const, conclusion: done } : { status: "in_progress" as const }), jobs: [] }),
      release: (sha: string, host: string, unstarted: boolean, repository = OURS) => me.mutation(api.ciLeases.release, { ...lease(repository, sha, host), unstarted }),
      finish: (sha: string, host: string, how: { conclusion: string; unstarted?: boolean } = { conclusion: "success" }) => me.mutation(api.ciLeases.finish, { ...lease(OURS, sha, host), ...how }),
      age: (sha: string, ms: number, beat = false) => w.t.run(async (ctx) => { const r = (await ctx.db.query("ci_leases").collect()).find((l) => l.sha === sha)!; await ctx.db.patch(r._id, { claimed_at: Date.now() - ms, ...(beat ? { heartbeat_at: Date.now() - ms } : {}) }); }),
      row: (sha: string) => w.t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).find((l) => l.sha === sha)!),
      benched: async () => (await w.t.query(internal.ciLeases.demand, { repository: OURS }))[0].benched_hosts ?? [],
    };
  };

  test("gets none once the pool found it deaf, and the pool hears since when a landing could be claimed", async () => {
    const w = await world();
    const since = async () => (await w.t.query(internal.ciLeases.demand, { repository: OURS }))[0]?.landing_since;
    await w.ask(OURS, SHA);
    expect(await since()).toBe((await w.row(SHA)).queued_at);
    await w.t.mutation(internal.ciLeases.benchDeaf, { repository: OURS, hosts: ["h1", "h3"] });
    expect((await w.benched()).sort()).toEqual(["h1", "h3"]);
    expect(await w.claim(SHA, "h1")).toMatchObject({ claimed: false });
    expect(await w.claim(SHA, "h2")).toMatchObject({ claimed: true });
    await w.ask(REPO, SHA2);
    expect(await w.claim(SHA2, "h1", REPO)).toMatchObject({ claimed: true });
    // Past its bench it may have jobs again, and stays doubted until a run of it shows.
    const doubted = async () => (await w.t.query(internal.ciLeases.demand, { repository: OURS }))[0].doubted_hosts;
    await w.t.run(async (ctx) => { const p = (await ctx.db.query("ci_pools").collect()).find((r) => r.repository === OURS)!; await ctx.db.patch(p._id, { benched: p.benched!.map((b) => ({ ...b, at: 1 })) }); });
    expect(await w.benched()).toEqual([]);
    expect((await doubted())!.sort()).toEqual(["h1", "h3"]);
    // Given back, it waits from then, not from when it was queued.
    await w.t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("ci_leases").collect()).find((l) => l.sha === SHA)!._id, { queued_at: 1 }); });
    await w.release(SHA, "h2", false);
    expect(await since()).toBe((await w.row(SHA)).updated_at);
  });

  test("gets no second job while it holds one, whatever it counts; another pool's host does", async () => {
    const w = await world();
    for (const repo of [OURS, REPO]) for (const sha of [SHA, SHA2]) await w.ask(repo, sha);
    expect(await w.claim(SHA, "h1")).toMatchObject({ claimed: true });
    expect(await w.claim(SHA, "h1")).toMatchObject({ claimed: true });
    expect(await w.claim(SHA2, "h1")).toMatchObject({ claimed: false, reason: "host_full" });
    expect(await w.claim(SHA2, "h2")).toMatchObject({ claimed: true });
    for (const sha of [SHA, SHA2]) expect(await w.claim(sha, "h1", REPO)).toMatchObject({ claimed: true });
  });

  test("loses a job it shows no run for, heartbeat or not, and gets none until the bench ends", async () => {
    const w = await world();
    for (const repo of [OURS, REPO]) for (const sha of [SHA, SHA2]) await w.ask(repo, sha);
    await w.claim(SHA, "h1");
    expect(await w.beat(SHA, "h1")).toMatchObject({ held: true });
    await w.age(SHA, NO_RUN_MS + 1000);
    expect(await w.beat(SHA, "h1")).toEqual({ held: false, holder: null });
    expect(await w.row(SHA)).toMatchObject({ status: "queued", attempts: 1, taken_from: { host: "h1" } });
    expect(await w.benched()).toEqual(["h1"]);
    expect(await w.claim(SHA2, "h1")).toMatchObject({ claimed: false, reason: "host_benched" });
    expect(await w.claim(SHA, "h2")).toMatchObject({ claimed: true });
    // Its run showing after all speaks neither for the host nor over the run that has the job now, before or after that one ends.
    await w.show(SHA, "h2");
    expect(await w.show(SHA, "h1")).toMatchObject({ written: false, run_id: `castci-${SHA.slice(0, 12)}-h2` });
    expect(await w.benched()).toEqual(["h1"]);
    await w.age(SHA, NO_RUN_MS + 1000);
    expect(await w.beat(SHA, "h2")).toMatchObject({ held: true });
    await w.finish(SHA, "h2");
    expect(await w.show(SHA, "h1")).toMatchObject({ written: false });
    // The bench ends by itself.
    await w.t.run(async (ctx) => { const p = (await ctx.db.query("ci_pools").collect()).find((r) => r.repository === OURS)!; await ctx.db.patch(p._id, { benched: [{ host: "h3", at: Date.now() - BENCH_MS - 1 }, { host: "h4", at: Date.now() }] }); });
    expect(await w.benched()).toEqual(["h4"]);
  });

  test("is benched too when its run died before one heartbeat, whether it comes back or another takes the job", async () => {
    for (const next of ["h1", "h2"]) {
      const w = await world();
      for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
      await w.claim(SHA, "h1");
      await w.age(SHA, LEASE_TTL_MS + 20_000, true);
      expect(await w.benched()).toEqual(["h1"]);
      expect((await w.claim(next === "h1" ? SHA2 : SHA, next)).claimed).toBe(next === "h2");
      expect(await w.benched()).toEqual(["h1"]);
      expect(await w.claim(SHA2, "h1")).toMatchObject({ claimed: false, reason: "host_benched" });
    }
    // One whose run had started died of something else: its host stays welcome.
    const w = await world();
    for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
    await w.claim(SHA, "h1");
    await w.show(SHA, "h1");
    await w.age(SHA, LEASE_TTL_MS + 20_000, true);
    expect(await w.benched()).toEqual([]);
    expect(await w.claim(SHA2, "h1")).toMatchObject({ claimed: true });
  });

  test("its last allowed attempt ends the job, and the run it had speaks for it no more", async () => {
    const w = await world();
    for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
    for (const h of ["h1", "h2", "h3"]) {
      expect(await w.claim(SHA, h)).toMatchObject({ claimed: true });
      await w.age(SHA, NO_RUN_MS + 1000);
      expect(await w.beat(SHA, h)).toMatchObject({ held: false });
    }
    expect(await w.row(SHA)).toMatchObject({ status: "done", conclusion: "infra", taken_from: { host: "h3" } });
    expect(await w.show(SHA, "h3")).toMatchObject({ written: false });
    expect(await w.finish(SHA, "h3")).toMatchObject({ finished: false });
    expect(await w.row(SHA)).toMatchObject({ conclusion: "infra" });
    expect(await w.claim(SHA2, "h3")).toMatchObject({ claimed: false, reason: "host_benched" });
  });

  test("stays benched when the pool stops it, or when it says that it could not start the run; not when it hands a job on", async () => {
    const stopped = await world();
    await stopped.ask(OURS, SHA);
    await stopped.claim(SHA, "h1");
    await stopped.age(SHA, LEASE_TTL_MS + 20_000, true);
    await stopped.t.mutation(internal.ciLeases.requeueHostLeases, { repository: OURS, hosts: ["h1"] });
    expect(await stopped.row(SHA)).toMatchObject({ status: "queued" });
    expect(await stopped.claim(SHA, "h1")).toMatchObject({ claimed: false, reason: "host_benched" });
    for (const unstarted of [true, false]) {
      const w = await world();
      for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
      await w.claim(SHA, "h1");
      expect(await w.release(SHA, "h1", unstarted)).toEqual({ released: true });
      expect(await w.row(SHA)).toMatchObject({ status: "queued" });
      expect((await w.claim(SHA2, "h1")).claimed).toBe(!unstarted);
    }
  });

  test("every run a job was taken from stays without a say, also once a later one finished it", async () => {
    const w = await world();
    await w.ask(OURS, SHA);
    for (const h of ["h1", "h2"]) {
      await w.claim(SHA, h);
      await w.age(SHA, NO_RUN_MS + 1000);
      await w.beat(SHA, h);
    }
    await w.claim(SHA, "h3");
    await w.show(SHA, "h3", "success");
    await w.finish(SHA, "h3");
    for (const h of ["h1", "h2"]) expect(await w.show(SHA, h)).toMatchObject({ written: false, conclusion: "success" });
  });

  test("a finished run's report coming again does not lift a later bench", async () => {
    const w = await world();
    for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
    await w.claim(SHA, "h1");
    await w.show(SHA, "h1", "success");
    await w.finish(SHA, "h1");
    await w.claim(SHA2, "h1");
    await w.age(SHA2, NO_RUN_MS + 1000);
    await w.beat(SHA2, "h1");
    expect(await w.benched()).toEqual(["h1"]);
    await w.show(SHA, "h1", "success");
    expect(await w.benched()).toEqual(["h1"]);
    expect(await w.claim(SHA2, "h1")).toMatchObject({ claimed: false, reason: "host_benched" });
  });

  test("another pool's host that keeps failing to start a run costs the job nothing: a healthy one still gets it", async () => {
    const w = await world();
    await w.ask(REPO, SHA);
    for (let i = 0; i < 4; i++) {
      expect(await w.claim(SHA, "h1", REPO)).toMatchObject({ claimed: true });
      expect(await w.release(SHA, "h1", true, REPO)).toEqual({ released: true });
    }
    expect(await w.claim(SHA, "h2", REPO)).toMatchObject({ claimed: true });
  });

  test("only the lease's own run shows that it started: its team, host and kind of run", async () => {
    const own = { workspace: "", host: "h1", run_kind: "landing" };
    for (const [other, held] of [[{}, true], [{ workspace: "team:other" }, false], [{ host: "h9" }, false], [{ run_kind: "main" }, false]] as const) {
      const w = await world();
      await w.ask(OURS, SHA);
      await w.claim(SHA, "h1");
      // A row alone, as a lease claimed before started_at was kept has it.
      await w.t.run(async (ctx) => { await ctx.db.insert("commit_ci", { ...own, workspace: `team:${w.team}`, repository: OURS, sha: SHA, name: "ci", kind: "runner", run_id: `castci-${SHA.slice(0, 12)}-h1`, status: "in_progress", started_at: 1, updated_at: 1, ...other } as any); });
      await w.age(SHA, NO_RUN_MS + 1000);
      expect((await w.beat(SHA, "h1")).held).toBe(held);
    }
  });

  test("a job that ended without a run costs its host nothing later, unless the host could not start it", async () => {
    for (const unstarted of [false, true]) {
      const w = await world();
      for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
      await w.claim(SHA, "h1");
      await w.finish(SHA, "h1", { conclusion: unstarted ? "infra" : "refused", unstarted });
      await w.age(SHA, NO_RUN_MS + 1000);
      expect(await w.claim(SHA, "h2")).toMatchObject({ claimed: false, reason: "done" });
      expect(await w.benched()).toEqual(unstarted ? ["h1"] : []);
      expect((await w.claim(SHA2, "h1")).claimed).toBe(!unstarted);
    }
  });

  test("two jobs from before the limit: the one whose run starts lifts the bench the other brought", async () => {
    const w = await world();
    for (const sha of [SHA, SHA2]) await w.ask(OURS, sha);
    await w.claim(SHA, "h1");
    await w.t.run(async (ctx) => { const r = (await ctx.db.query("ci_leases").collect()).find((l) => l.sha === SHA2)!; await ctx.db.patch(r._id, { status: "running", host: "h1", run_id: `${SHA2.slice(0, 12)}-h1`, claimed_at: Date.now(), heartbeat_at: Date.now(), attempts: 1 }); });
    await w.age(SHA, NO_RUN_MS + 1000);
    expect(await w.beat(SHA, "h1")).toMatchObject({ held: false });
    expect(await w.benched()).toEqual(["h1"]);
    await w.show(SHA2, "h1");
    expect(await w.benched()).toEqual([]);
  });

  test("keeps a job whose run shows, however long it takes; another pool's host is asked for no run", async () => {
    const w = await world();
    await w.ask(OURS, SHA);
    await w.claim(SHA, "h1");
    await w.show(SHA, "h1");
    await w.age(SHA, 60 * 60_000);
    expect(await w.beat(SHA, "h1")).toMatchObject({ held: true });
    await w.ask(REPO, SHA2);
    await w.claim(SHA2, "h1", REPO);
    await w.age(SHA2, 60 * 60_000);
    expect(await w.beat(SHA2, "h1", REPO)).toMatchObject({ held: true });
  });

  test("codecast's limit is its ci.toml's", async () => {
    const toml = Bun.TOML.parse(await Bun.file(new URL("../../../.codecast/ci.toml", import.meta.url)).text()) as { runs_per_host?: number };
    expect(POOL_RUNS_PER_HOST[OURS]).toBe(toml.runs_per_host ?? 1);
  });
});
