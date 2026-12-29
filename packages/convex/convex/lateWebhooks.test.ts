// A GitHub delivery whose scheduled job never starts is worked off by the sweep (ct-120859): once, in its branch's
// order, a fixed number a pass. The queue of scheduled jobs stands still in every test here. Synthetic data only.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { CI_REPOSITORIES, LATE_MAX } from "./lateWebhooks";
import { JOB_QUEUE_CHECKS_KEY } from "./lib/systemConfigRead";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const T0 = Date.parse("2026-12-28T18:28:30Z");
const at = (minutes: number) => { setSystemTime(new Date(T0 + minutes * 60_000)); };
const sha = (n: number) => n.toString(16).padStart(40, "0");
const realTimeout = globalThis.setTimeout;

beforeEach(() => { at(0); globalThis.setTimeout = (() => 0) as any; });
afterEach(() => { globalThis.setTimeout = realTimeout; setSystemTime(); });

async function world() {
  const t = convexTest(schema, allModules);
  const team = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    await ctx.db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all" });
    return team;
  });
  let n = 0;
  const deliver = (event_type: string, body: Record<string, unknown>, action?: string) => t.mutation(internal.githubWebhooks.storeWebhookEvent, {
    delivery_id: `d-${++n}`, event_type, ...(action ? { action } : {}),
    payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "zed", id: 5 }, pusher: { name: "zed" }, ...body }),
  });
  const push = (k: number, branch = "main", commits?: unknown[]) => deliver("push", {
    ref: `refs/heads/${branch}`, before: sha(k - 1), after: sha(k),
    commits: commits ?? [{ id: sha(k), message: `push ${k}`, timestamp: "2026-12-28T18:28:00Z", author: { name: "Zed" }, added: [], modified: ["a.ts"], removed: [] }],
  });
  const all = (table: string) => t.run(async (ctx: any) => await ctx.db.query(table).collect()) as Promise<any[]>;
  return {
    t, team, deliver, push, all,
    sweep: () => t.action(internal.lateWebhooks.sweep, {}),
    commits: async () => (await all("commits")).map((c) => c.message),
    left: async () => (await all("github_webhook_events")).filter((e) => !e.processed).length,
  };
}

test("a push whose job never runs is known after two minutes, and its job coming later changes nothing", async () => {
  const w = await world();
  await w.push(1);
  at(1);
  expect(await w.sweep()).toEqual({ events: 0, ci: 0 });
  at(3);
  expect(await w.sweep()).toEqual({ events: 1, ci: 0 });
  const [commit] = await w.all("commits");
  expect(commit).toMatchObject({ sha: sha(1), message: "push 1", branch: "main", main_at: expect.any(Number) });
  const events = (await w.all("external_events")).length;
  const [stored] = await w.all("github_webhook_events");
  at(26);
  expect(await w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id: stored._id })).toMatchObject({ success: false });
  expect(await w.sweep()).toEqual({ events: 0, ci: 0 });
  expect(await w.all("commits")).toEqual([commit]);
  expect(await w.all("external_events")).toHaveLength(events);
});

test("a pass takes a fixed number, oldest first", async () => {
  const w = await world();
  for (let k = 1; k <= LATE_MAX + 2; k++) await w.push(k);
  at(3);
  expect((await w.sweep()).events).toBe(LATE_MAX);
  expect(await w.commits()).toEqual(Array.from({ length: LATE_MAX }, (_, i) => `push ${i + 1}`));
  expect((await w.sweep()).events).toBe(2);
  const order = (await w.all("commits")).sort((a, b) => a.main_at - b.main_at).map((c) => c.message);
  expect(order).toEqual(Array.from({ length: LATE_MAX + 2 }, (_, i) => `push ${i + 1}`));
});

test("a delivery its processor cannot read holds back its own branch only, and is given up after three tries", async () => {
  const w = await world();
  await w.push(1, "a", [null]);
  await w.push(2, "a");
  await w.push(3, "b");
  at(3);
  expect((await w.sweep()).events).toBe(1);
  expect(await w.commits()).toEqual(["push 3"]);
  await w.sweep();
  await w.sweep();
  expect(await w.commits()).toEqual(["push 3"]);
  expect((await w.sweep()).events).toBe(1);
  expect(await w.commits()).toEqual(["push 3", "push 2"]);
  expect(await w.left()).toBe(0);
});

test("a new head of a pull request is applied once: the job coming later leaves the new checks alone", async () => {
  const w = await world();
  const pr = await w.t.run(async (ctx: any) => {
    // No App on the repository, so nothing here asks GitHub for the files.
    for (const i of await ctx.db.query("github_app_installations").collect()) await ctx.db.delete(i._id);
    return await ctx.db.insert("pull_requests", {
      team_id: w.team, github_pr_id: 1012, repository: REPO, number: 12, title: "PR 12", body: "", state: "open",
      author_github_username: "ana", linked_session_ids: [], created_at: 0, updated_at: 0, head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(1),
    });
  });
  await w.deliver("pull_request", { pull_request: { id: 1012, number: 12, head: { ref: "ana/pr-12", sha: sha(2) }, base: { ref: "main", sha: sha(9) }, user: { login: "ana", id: 6 } } }, "synchronize");
  at(3);
  expect((await w.sweep()).events).toBe(1);
  const checks = [{ name: "test", status: "completed", conclusion: "success", updated_at: 1 }];
  await w.t.run(async (ctx: any) => { expect((await ctx.db.get(pr)).head_sha).toBe(sha(2)); await ctx.db.patch(pr, { checks }); });
  const [event] = await w.all("github_webhook_events");
  expect(await w.t.action(internal.githubWebhooks.processPRSynchronizeEvent, { event_id: event._id })).toMatchObject({ success: false });
  // Both read it before either wrote: the second write finds it taken.
  expect(await w.t.mutation(internal.githubWebhooks.applyPRSynchronize, { event_id: event._id, pr_id: pr, head_sha: sha(2) })).toEqual({ ok: false, taken: true });
  expect((await w.t.run(async (ctx: any) => await ctx.db.get(pr))).checks).toEqual(checks);
});

test("CI deliveries are folded without another job for them", async () => {
  const w = await world();
  const jobs = async () => (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((j: any) => j.name.endsWith(":drainCiEvents")).length;
  for (let id = 1; id <= 3; id++) await w.deliver("check_run", { check_run: { id, name: `job ${id}`, status: "completed", conclusion: "success", head_sha: sha(1), pull_requests: [], check_suite: { id: 9 }, app: { slug: "github-actions" } } }, "completed");
  expect(await jobs()).toBe(1);
  at(3);
  expect(await w.sweep()).toEqual({ events: 0, ci: 3 });
  expect(await w.left()).toBe(0);
  expect(await jobs()).toBe(1);
});

test("the off switch stops the sweep, and what waited goes once it is on", async () => {
  const w = await world();
  await w.push(1);
  at(3);
  const row = await w.t.run(async (ctx: any) => await ctx.db.insert("system_config", { key: JOB_QUEUE_CHECKS_KEY, value: "off", updated_at: 1 }));
  expect(await w.sweep()).toEqual({ events: 0, ci: 0 });
  expect(await w.left()).toBe(1);
  await w.t.run(async (ctx: any) => { await ctx.db.patch(row, { value: "on" }); });
  expect((await w.sweep()).events).toBe(1);
});

/** CI deliveries as they are stored, one for each repository. */
const ciStored = (w: Awaited<ReturnType<typeof world>>, repositories: string[], processed: boolean) => w.t.run(async (ctx: any) => {
  for (const repository of repositories) await ctx.db.insert("github_webhook_events", {
    delivery_id: `ci-${repository}`, event_type: "workflow_run", action: "completed", processed, ci_repository: repository, created_at: Date.now(),
    payload: processed ? "" : JSON.stringify({ repository: { full_name: repository } }),
  });
});
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `acme/app-${String(i).padStart(4, "0")}`);

test("a late CI delivery is found behind any number of repositories that have none", async () => {
  const w = await world();
  await ciStored(w, numbered(2 * CI_REPOSITORIES + 1), true);
  await ciStored(w, ["acme/last"], false);
  at(3);
  expect(await w.sweep()).toEqual({ events: 0, ci: 1 });
  expect(await w.left()).toBe(0);
});

test("the repository whose CI deliveries wait longest goes first", async () => {
  const w = await world();
  await ciStored(w, ["acme/last"], false);
  at(1);
  await ciStored(w, numbered(15), false);
  at(4);
  await w.sweep();
  const waiting = (await w.all("github_webhook_events")).filter((e) => !e.processed).map((e) => e.ci_repository);
  expect(waiting).toHaveLength(6);
  expect(waiting).not.toContain("acme/last");
});

test("deliveries the sweep leaves alone do not hide the one behind them", async () => {
  const w = await world();
  // Stored before the order was kept, more of them than one query reads.
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 70; i++) await ctx.db.insert("github_webhook_events", { delivery_id: `old-${i}`, event_type: "pull_request", action: "edited", processed: false, created_at: Date.now(), payload: "x".repeat(60_000) });
  });
  await w.push(1);
  at(3);
  expect(await w.sweep()).toEqual({ events: 1, ci: 0 });
  expect(await w.commits()).toEqual(["push 1"]);
  expect(await w.left()).toBe(70);
});
