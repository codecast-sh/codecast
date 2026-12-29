// A push larger than one transaction is recorded whole (2026-12-31: 88 commits pushed at once passed Convex's limits, so
// none was known to be on main, and automatic deploys of that repository stopped). Run under Convex's real limits.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { internal } from "./_generated/api";
import { pageRoom } from "./lib/pageBudget";
import { largeWorld, REPO, sha, stopWorlds } from "./largePush.testkit";

setDefaultTimeout(240_000);
const T0 = Date.parse("2026-12-31T07:24:44Z");
afterEach(async () => { await stopWorlds(); setSystemTime(); });

type World = Awaited<ReturnType<typeof largeWorld>>;
type Row = Record<string, any>;

/** Run a stored push to its end; how many pages it took. */
async function pages(w: World, id: any): Promise<number> {
  for (let n = 1; ; n++) if (!(await w.step(id)).more) return n;
}
const onMain = async (w: World) => (await w.all("commits")).filter((c) => c.main_at != null).sort((a, b) => a.main_at - b.main_at);
const jobs = async (w: World, name: string) => (await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => j.state.kind === "pending" && j.name.endsWith(name));
const autoTarget = (w: World) => w.t.run((ctx: any) => ctx.db.insert("deploy_targets", { workspace: `team:${w.team}`, team_id: w.team, repository: REPO, name: "production", command: "./deploy.sh $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: [], device_id: "d", root: "/r", publisher_user_id: w.user, published_at: 1, updated_at: 1 }));
/** What a push leaves behind, without ids and clocks. */
async function told(w: World) {
  const strip = (r: Row, ...keys: string[]) => Object.fromEntries(Object.entries(r).filter(([k]) => !["_id", "_creationTime", "updated_at", ...keys].includes(k)));
  return {
    commits: (await onMain(w)).map((r) => strip(r)),
    tasks: (await w.all("tasks")).map((r) => [r.short_id, r.landed]),
    changes: (await w.all("code_changes")).map((r) => strip(r)),
    events: (await w.all("external_events")).filter((e) => !e.dedupe_key.includes(":old-")).map((r) => strip(r, "created_at", "commit_id")),
  };
}

test("88 commits with the history real work has are past what one transaction may read, and are recorded whole", async () => {
  setSystemTime(T0);
  const w = await largeWorld({ tasks: 88, events: 60, changes: "ended" });
  await autoTarget(w);
  const commits = w.commits(0, 88);
  const id = await w.store(w.payload(0, commits, T0));
  expect(await pages(w, id)).toBeGreaterThan(2);

  const main = await onMain(w);
  expect(main.map((c) => c.sha)).toEqual(commits.map((c) => c.id));
  expect(main.map((c) => c.main_at - T0)).toEqual(commits.map((_, i) => 999 + i));
  expect(new Set(main.map((c) => c.main_push))).toEqual(new Set([sha(88)]));
  expect((await w.all("tasks")).every((t) => t.landed?.own_at)).toBe(true);
  const changes = await w.all("code_changes");
  expect(changes.every((c) => c.landed_at === T0)).toBe(true);
  expect((await w.all("external_events")).filter((e) => e.kind === "push")).toHaveLength(1);
  expect(await jobs(w, ":autoDeployTargets")).toHaveLength(1);
  expect(await w.all("github_push_progress")).toEqual([]);
  expect((await w.all("github_webhook_events"))[0].processed).toBe(true);
  // Heard again, it says nothing new.
  const before = await told(w);
  expect(await w.step(id)).toMatchObject({ success: false });
  expect(await told(w)).toEqual(before);
});

test("300 commits: main's order is whole before the one automatic check, and each change keeps all its commits", async () => {
  setSystemTime(T0);
  const w = await largeWorld({ tasks: 60, events: 15 });
  await autoTarget(w);
  // Two changes by their branch: one's commits lie in a row across a page's end, the other's far apart.
  const near = [98, 99, 100, 101, 102, 103], far = [5, 150, 299];
  const change = (branch: string, head: number) => w.t.run((ctx: any) => ctx.db.insert("code_changes", { short_id: `chg-${head}`, user_id: w.user, workspace: `team:${w.team}`, title: branch, title_source: "branch", source: "branch", repository: REPO, branch, head_sha: sha(head), started_at: 1, created_at: 1, updated_at: 1 }));
  await change("near", 103);
  await change("far", 299);
  for (const [branch, ns] of [["near", near], ["far", far]] as const) for (const n of ns) {
    await w.t.run((ctx: any) => ctx.db.insert("commits", { sha: sha(n), message: "m", author_name: "Ana", author_email: "", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, team_id: w.team, branch }));
  }
  const id = await w.store(w.payload(0, w.commits(0, 300), T0));
  for (let more = true; more; ) {
    more = !!(await w.step(id)).more;
    const main = await onMain(w);
    expect(main.map((c) => c.sha)).toEqual(Array.from({ length: main.length }, (_, i) => sha(i + 1)));
    expect((await jobs(w, ":autoDeployTargets")).length).toBe(main.length === 300 ? 1 : 0);
    if (more) expect((await w.all("github_webhook_events"))[0].processed).toBe(false);
  }
  expect((await onMain(w)).length).toBe(300);
  const landed = Object.fromEntries((await w.all("code_changes")).map((c) => [c.branch, [c.landed_sha, c.landed_shas, c.landed_base_sha]]));
  expect(landed).toEqual({ near: [sha(103), near.map(sha), sha(97)], far: [sha(299), far.map(sha), undefined] });
  expect((await w.all("external_events")).filter((e) => e.kind === "push").map((e) => [e.title, e.meta.commit_count])).toEqual([["Pushed 300 commits to main", 300]]);
});

test("paged or in one transaction, a push leaves the same behind", async () => {
  const run = async (tries: number) => {
    setSystemTime(T0);
    const w = await largeWorld({ tasks: 6, events: 12, changes: "ended", limits: {} });
    const id = await w.store(w.payload(0, w.commits(0, 24), T0));
    let steps = 0;
    for (let more = true; more; steps++) {
      if (tries) await w.t.run((ctx) => ctx.db.patch(id, { late_tries: tries }));
      more = !!(await w.step(id)).more;
    }
    const ids = [...w.sessions, ...w.tasks, w.team, w.user].map(String);
    return { steps, told: JSON.parse(JSON.stringify(await told(w)).replace(/"([^"]+)"/g, (m, x) => (ids.includes(x) ? `"#${ids.indexOf(x)}"` : m))) };
  };
  const [one, many] = [await run(0), await run(4)];
  expect(one.steps).toBe(1);
  expect(many.steps).toBeGreaterThan(5);
  expect(many.told).toEqual(one.told);
});

test("an ordinary push is one transaction and schedules no page", async () => {
  const w = await largeWorld({ tasks: 10, events: 40, changes: "ended" });
  const id = await w.store(w.payload(0, w.commits(0, 10), Date.now()));
  expect(await w.step(id, false)).toEqual({ success: true, commits_created: 10 });
  expect(await jobs(w, ":processPushEvent")).toHaveLength(0);
});

describe("a push whose page failed", () => {
  /** The next `times` pages throw where the commit is written. */
  const failing = async (w: World, times: number, run: () => Promise<unknown>) => {
    const real = Date.prototype.getTime;
    const bad = new Date("2026-12-31T04:32:36Z").getTime();
    let left = times;
    Date.prototype.getTime = function () { const at = real.call(this); if (at === bad && left > 0) { left--; throw new Error("a page failed"); } return at; };
    try { return await run(); } finally { Date.prototype.getTime = real; }
  };

  test("is gone on with by the late sweep, from where it stood", async () => {
    setSystemTime(T0);
    const w = await largeWorld({ tasks: 10, events: 5 });
    const id = await w.store(w.payload(0, w.commits(0, 150, (n) => (n === 120 ? { timestamp: "2026-12-31T04:32:36Z" } : {})), T0));
    await w.step(id);
    const at = (await onMain(w)).length;
    expect(at).toBeGreaterThan(0);
    await failing(w, 1, async () => {
      setSystemTime(T0 + 3 * 60_000);
      await w.t.action(internal.lateWebhooks.sweep, {});
      expect((await w.all("github_webhook_events"))[0]).toMatchObject({ processed: false, late_tries: 1 });
      setSystemTime(T0 + 5 * 60_000);
      expect(await w.t.action(internal.lateWebhooks.sweep, {})).toMatchObject({ events: 1 });
    });
    expect((await onMain(w)).map((c) => c.sha)).toEqual(Array.from({ length: 150 }, (_, i) => sha(i + 1)));
    expect((await w.all("github_webhook_events"))[0]).toMatchObject({ processed: true });
  });

  test("leaves nothing half done behind once it is given up", async () => {
    setSystemTime(T0);
    const w = await largeWorld({ tasks: 10, events: 5 });
    const id = await w.store(w.payload(0, w.commits(0, 150, (n) => (n === 120 ? { timestamp: "2026-12-31T04:32:36Z" } : {})), T0));
    await w.step(id);
    await failing(w, 99, async () => {
      for (let i = 1; i <= 12; i++) { setSystemTime(T0 + 3 * i * 60_000); await w.t.action(internal.lateWebhooks.sweep, {}); }
    });
    expect((await w.all("github_webhook_events"))[0]).toMatchObject({ processed: true, late_tries: 3 });
    expect(await w.all("github_push_progress")).toEqual([]);
    // What is on record of main is its start, in order.
    const main = await onMain(w);
    expect(main.length).toBeLessThan(120);
    expect(main.map((c) => c.sha)).toEqual(main.map((_, i) => sha(i + 1)));
  });
});

test("a page stops at its share of any limit, a failed try halves it, and one step always goes", async () => {
  const steps = async (used: (n: number) => number, tries = 0) => {
    let n = 0;
    const room = pageRoom({ meta: { getTransactionMetrics: async () => ({ bytesRead: { used: used(n), remaining: 1000 - used(n) }, documentsRead: { used: 0, remaining: 10 } }) } }, tries);
    while (await room()) n++;
    return n;
  };
  expect(await steps((n) => n * 40)).toBe(10);
  expect(await steps((n) => n * 40, 1)).toBe(5);
  expect(await steps(() => 0)).toBe(100);
  expect(await steps(() => 0, 2)).toBe(25);
  expect(await steps(() => 999)).toBe(1);
});
