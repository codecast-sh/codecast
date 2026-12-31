// CI deliveries drain per repository. A busy repository's CI sends a check_run
// per job per commit (meadowlark: ~72 per PR head, 418 for one commit on main)
// and one scheduled job per delivery held the scheduler's slots for many
// minutes, delaying every other scheduled write in prod. A delivery now joins
// its repository's queue, the first one schedules a drain, and the drain folds
// a batch: one write per PR and one merge state refresh per settled PR.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { getPullRequest } from "./lib/prParts";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { CI_DRAIN_SETTLE_MS } from "./githubWebhooks";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./githubWebhooks.ts": () => import("./githubWebhooks"),
  "./githubApp.ts": () => import("./githubApp"),
  "./prShepherd.ts": () => import("./prShepherd"),
  "./changes.ts": () => import("./changes"),
  "./changesSchedule.ts": () => import("./changesSchedule"),
  "./teamFeatures.ts": () => import("./teamFeatures"),
  "./taskWaits.ts": () => import("./taskWaits"),
};

const REPO = "acme/app";
const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);
const SETTLED_MS = CI_DRAIN_SETTLE_MS + 1;

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 0, invite_code: "acme" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1012, repository: REPO, number: 12, title: "PR 12", body: "", state: "open",
      author_github_username: "ana", linked_session_ids: [], created_at: 0, updated_at: 0, head_ref: "ana/pr-12", base_ref: "main", head_sha: HEAD,
    } as any);
    return { team, pr };
  });

  let delivery = 0;
  const deliver = (event_type: string, body: Record<string, unknown>) =>
    t.mutation(internal.githubWebhooks.storeWebhookEvent, {
      delivery_id: `d-${++delivery}`, event_type, action: "completed",
      payload: JSON.stringify({ repository: { full_name: REPO }, sender: { login: "ci" }, ...body }),
    });
  const checkRun = (id: number, head: string, prNumbers: number[]) => deliver("check_run", {
    check_run: {
      id, name: `job ${id}`, status: "completed", conclusion: "success", head_sha: head, html_url: `https://ci/${id}`,
      pull_requests: prNumbers.map((number) => ({ number })), check_suite: { id: 900 }, app: { slug: "github-actions" },
    },
  });
  const pending = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j) => j.state.kind === "pending"));
  const named = async (suffix: string) => (await pending()).filter((j) => j.name.endsWith(suffix));
  const unprocessed = () => t.run(async (ctx) => (await ctx.db.query("github_webhook_events").collect()).filter((e) => !e.processed));
  const drainNow = () => t.mutation(internal.githubWebhooks.drainCiEvents, { repository: REPO });
  // A pass once every delivery stored so far is old enough for it to read.
  const drain = () => {
    setSystemTime(new Date(Date.now() + SETTLED_MS));
    return drainNow();
  };
  return { t, ids, deliver, checkRun, named, unprocessed, drain, drainNow };
}

describe("CI deliveries drain per repository", () => {
  test("a matrix of deliveries schedules one drain, not one job each", async () => {
    const s = await setup();
    await s.deliver("workflow_run", { workflow_run: { id: 5, check_suite_id: 900, event: "pull_request", head_sha: HEAD, status: "completed" } });
    for (let i = 0; i < 72; i++) await s.checkRun(1000 + i, HEAD, [12]);
    for (let i = 0; i < 5; i++) await s.checkRun(2000 + i, MAIN, []);

    expect(await s.named(":drainCiEvents")).toHaveLength(1);
    for (const old of [":processCheckRunEvent", ":processWorkflowRunEvent", ":processCheckSuiteEvent"]) {
      expect(await s.named(old)).toHaveLength(0);
    }
    expect(await s.unprocessed()).toHaveLength(78);
  });

  test("a delivery over a document's size is stored shortened, not lost", async () => {
    const s = await setup();
    await s.deliver("check_run", {
      check_run: { id: 1, name: "job", status: "completed", conclusion: "success", head_sha: HEAD, html_url: "https://ci/1",
        pull_requests: [{ number: 12 }], check_suite: { id: 900 }, app: { slug: "github-actions" }, output: { text: "x".repeat(1_500_000) } },
    });
    const rows = await s.t.run(async (ctx) => ctx.db.query("github_webhook_events").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.length).toBeLessThan(1_000_000);
    await s.drain();
    const pr = await s.t.run(async (ctx) => getPullRequest(ctx, s.ids.pr));
    expect(pr?.checks?.length).toBe(1);
  });

  test("a drained delivery keeps its row for dedupe but drops its payload", async () => {
    const s = await setup();
    await s.checkRun(1000, HEAD, [12]);
    await s.drain();
    const rows = await s.t.run(async (ctx) => ctx.db.query("github_webhook_events").collect());
    expect(rows.map((r) => [r.processed, r.payload])).toEqual([[true, ""]]);
    const pr = await s.t.run(async (ctx) => getPullRequest(ctx, s.ids.pr));
    expect(pr?.checks?.length).toBe(1);
  });

  test("a delivery whose step throws keeps its payload for two more tries, and the rest of the batch goes on", async () => {
    const s = await setup();
    await s.checkRun(1000, HEAD, [12]);
    await s.checkRun(1001, HEAD, [12]);
    await s.t.run(async (ctx) => {
      const [, bad] = await ctx.db.query("github_webhook_events").collect();
      const payload = JSON.parse(bad.payload);
      payload.check_run.pull_requests = [null];
      await ctx.db.patch(bad._id, { payload: JSON.stringify(payload) });
    });
    expect(await s.drain()).toMatchObject({ events: 1, prs: 1, failed: ["check_run"] });
    const [left] = await s.unprocessed();
    expect(left).toMatchObject({ late_tries: 1 });
    expect(JSON.parse(left.payload).check_run.id).toBe(1001);
    // What stood in the way is gone: the next pass folds it, and tells green no second time.
    const { _id, payload } = left;
    const good = JSON.parse(payload);
    good.check_run.pull_requests = [{ number: 12 }];
    await s.t.run(async (ctx) => { await ctx.db.patch(_id, { payload: JSON.stringify(good) }); });
    expect(await s.drain()).toMatchObject({ events: 1, prs: 1, failed: [] });
    expect((await s.t.run(async (ctx) => getPullRequest(ctx, s.ids.pr)))?.checks?.length).toBe(2);
    expect(await s.unprocessed()).toHaveLength(0);
    // One that never works is given up after three tries.
    await s.t.run(async (ctx) => { await ctx.db.patch(_id, { payload, processed: false, late_tries: undefined }); });
    for (const left of [1, 1, 0]) {
      expect(await s.drain()).toMatchObject({ events: 0, failed: ["check_run"] });
      expect(await s.unprocessed()).toHaveLength(left);
    }
  });

  test("a drain folds the batch into one PR write and asks for its merge state once", async () => {
    const s = await setup();
    await s.deliver("workflow_run", { workflow_run: { id: 5, check_suite_id: 900, event: "pull_request", head_sha: HEAD, status: "completed" } });
    for (let i = 0; i < 40; i++) await s.checkRun(1000 + i, HEAD, [12]);
    for (let i = 0; i < 5; i++) await s.checkRun(2000 + i, MAIN, []);

    expect(await s.drain()).toMatchObject({ events: 46, prs: 1, settled: 1, failed: [] });
    expect(await s.unprocessed()).toHaveLength(0);

    const pr = await s.t.run(async (ctx) => getPullRequest(ctx, s.ids.pr));
    expect(pr!.checks).toHaveLength(40);
    expect(pr!.checks_state).toBe("success");
    // The workflow_run in the same batch landed first, so each check knows its event.
    expect(pr!.checks!.every((c: any) => c.event === "pull_request")).toBe(true);

    const refreshes = await s.named(":refreshMergeStates");
    expect(refreshes).toHaveLength(1);
    expect((refreshes[0].args[0] as any).pr_ids).toEqual([s.ids.pr]);
    expect(await s.named(":refreshMergeState")).toHaveLength(0);

    const green = await s.t.run(async (ctx) => (await ctx.db.query("external_events").collect())
      .filter((e: any) => e.kind === "pr_check" && e.title === "CI passed on PR #12"));
    expect(green).toHaveLength(1);
  });

  test("another completion on a PR already settled green asks GitHub nothing new", async () => {
    const s = await setup();
    for (let i = 0; i < 10; i++) await s.checkRun(1000 + i, HEAD, [12]);
    expect(await s.drain()).toMatchObject({ settled: 1 });
    // Later legs of the same matrix land in later drains; the fold stays green.
    for (let i = 0; i < 10; i++) await s.checkRun(1100 + i, HEAD, [12]);
    expect(await s.drain()).toMatchObject({ prs: 1, settled: 0 });
    await s.checkRun(1200, HEAD, [12]);
    expect(await s.drain()).toMatchObject({ prs: 1, settled: 0 });
    expect(await s.named(":refreshMergeStates")).toHaveLength(1);
  });

  test("a check that runs and finishes inside one drain still asks once the PR settles again", async () => {
    const s = await setup();
    await s.checkRun(1000, HEAD, [12]);
    expect(await s.drain()).toMatchObject({ settled: 1 });
    // A new check is queued and completes before the next drain: the fold reads green before and after.
    await s.deliver("check_run", {
      check_run: { id: 1300, name: "job 1300", status: "queued", conclusion: null, head_sha: HEAD, html_url: "https://ci/1300",
        pull_requests: [{ number: 12 }], check_suite: { id: 900 }, app: { slug: "github-actions" } },
    });
    await s.checkRun(1300, HEAD, [12]);
    expect(await s.drain()).toMatchObject({ settled: 1 });
  });

  test("a queue longer than one batch drains in more than one pass", async () => {
    const s = await setup();
    for (let i = 0; i < 80; i++) await s.checkRun(1000 + i, HEAD, [12]);
    expect((await s.drain()).events).toBe(50);
    expect(await s.unprocessed()).toHaveLength(30);
    // The pass that hit the batch size scheduled the next (plus the first delivery's own drain).
    expect(await s.named(":drainCiEvents")).toHaveLength(2);
    // That pass kept its claim: a delivery now joins the queue without a third drain.
    await s.checkRun(5000, HEAD, [12]);
    expect(await s.named(":drainCiEvents")).toHaveLength(2);
    expect((await s.drain()).events).toBe(31);
    expect(await s.unprocessed()).toHaveLength(0);
  });

  test("a delivery after the drain emptied the queue schedules a fresh drain", async () => {
    const s = await setup();
    await s.checkRun(1000, HEAD, [12]);
    expect((await s.drain()).events).toBe(1);
    // The pass that drained something keeps the claim; the empty pass after it releases.
    expect((await s.drain()).events).toBe(0);
    const before = (await s.named(":drainCiEvents")).length;
    await s.checkRun(1001, HEAD, [12]);
    expect((await s.named(":drainCiEvents")).length).toBe(before + 1);
  });

  test("a pass reads only what existed when it began, and the queue is never released with a delivery in it", async () => {
    const s = await setup();
    const start = Date.now();
    await s.checkRun(1000, HEAD, [12]);
    // A delivery that lands while the drain runs is stamped after the pass began.
    setSystemTime(new Date(start + 10_000));
    await s.checkRun(1001, HEAD, [12]);
    setSystemTime(new Date(start + 1_000));
    expect((await s.drain()).events).toBe(1);
    // The delivery that joined during the pass saw the claim and scheduled nothing.
    // A pass that finds nothing in its window still sees it in the queue, keeps
    // the claim and goes again instead of releasing.
    setSystemTime(new Date(start + 2_000));
    expect((await s.drain()).events).toBe(0);
    const marker = await s.t.run(async (ctx) => (await ctx.db.query("drain_markers").collect())[0]);
    expect(marker.scheduled).toBe(true);
    setSystemTime(new Date(start + 20_000));
    expect((await s.drain()).events).toBe(1);
    expect(await s.unprocessed()).toHaveLength(0);
  });

  test("a pass leaves a delivery whose store may still be committing to the next pass, a settle away", async () => {
    const s = await setup();
    const start = Date.now();
    setSystemTime(new Date(start));
    await s.checkRun(1000, HEAD, [12]);
    // A store that began 300 ms before the pass: in prod it can commit under the
    // pass, and a pass whose range held it is thrown away.
    setSystemTime(new Date(start + 2_000));
    await s.checkRun(1001, HEAD, [12]);
    setSystemTime(new Date(start + 2_300));
    expect((await s.drainNow()).events).toBe(1);
    expect(await s.unprocessed()).toHaveLength(1);
    // Nothing old enough yet: the pass keeps the claim and comes back once it is.
    const before = new Set((await s.named(":drainCiEvents")).map((j) => j._id));
    expect((await s.drainNow()).events).toBe(0);
    const again = (await s.named(":drainCiEvents")).filter((j) => !before.has(j._id));
    expect(again.map((j) => j.scheduledTime)).toEqual([start + 2_300 + CI_DRAIN_SETTLE_MS]);
    setSystemTime(new Date(again[0].scheduledTime));
    expect((await s.drainNow()).events).toBe(1);
    expect(await s.unprocessed()).toHaveLength(0);
  });

  test("a busy queue's passes rewrite the marker only as the claim ages, so deliveries reading it rarely conflict", async () => {
    const s = await setup();
    const start = Date.now();
    const writes = () => s.t.run(async (ctx) => (await ctx.db.query("drain_markers").collect())[0]);
    await s.checkRun(1000, HEAD, [12]);
    expect((await s.drain()).events).toBe(1);
    const claimed = await writes();
    // Passes every 2s for 30s: the claim is fresh, so no pass rewrites it.
    for (let i = 1; i <= 15; i++) {
      setSystemTime(new Date(start + i * 2_000));
      await s.checkRun(2000 + i, HEAD, [12]);
      expect((await s.drain()).events).toBe(1);
    }
    expect((await writes()).scheduled_at).toBe(claimed.scheduled_at);
    // Past a third of the stale window, the next pass renews it.
    setSystemTime(new Date(start + 41_000));
    await s.checkRun(3000, HEAD, [12]);
    expect((await s.drain()).events).toBe(1);
    expect((await writes()).scheduled_at).toBe(start + 41_000 + SETTLED_MS);
    // A delivery while the claim is renewed schedules no extra drain.
    const before = (await s.named(":drainCiEvents")).length;
    setSystemTime(new Date(start + 150_000));
    await s.checkRun(3001, HEAD, [12]);
    expect((await s.named(":drainCiEvents")).length).toBe(before);
  });

  test("a delivery that finds the queue stale schedules a fresh drain, once per window", async () => {
    const s = await setup();
    await s.checkRun(1000, HEAD, [12]);
    // The scheduled drain died.
    await s.t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.name.endsWith(":drainCiEvents")) await ctx.scheduler.cancel(job._id);
      }
    });
    // A delivery while the queue is fresh joins it: its drain is still on the way.
    await s.checkRun(1001, HEAD, [12]);
    expect(await s.named(":drainCiEvents")).toHaveLength(0);
    // Three minutes on, the next delivery schedules another; the one after waits.
    setSystemTime(new Date(Date.now() + 3 * 60_000));
    await s.checkRun(1002, HEAD, [12]);
    await s.checkRun(1003, HEAD, [12]);
    expect(await s.named(":drainCiEvents")).toHaveLength(1);
    expect((await s.drain()).events).toBe(4);
  });
});
