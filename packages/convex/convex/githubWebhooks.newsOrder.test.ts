// An older GitHub delivery worked off after a newer one of the same pull request, status, deployment or review thread
// leaves the newer news standing (ct-120903). Its own job failed or came late, so the late sweep takes it, or the job
// itself runs after the newer one's. Synthetic data only.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { githubProcessorOf } from "./lib/githubProcessors";
import { writePrParts } from "./lib/prParts";
import { liveDeployOf } from "@codecast/shared/contracts/deploys";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const T0 = Date.parse("2026-12-29T10:00:00Z");
const at = (minutes: number) => { setSystemTime(new Date(T0 + minutes * 60_000)); };
const time = (second: number) => new Date(T0 + second * 1000).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");
const realTimeout = globalThis.setTimeout;

beforeEach(() => { at(0); globalThis.setTimeout = (() => 0) as any; });
afterEach(() => { globalThis.setTimeout = realTimeout; setSystemTime(); });

const CHECKS = [{ name: "test", status: "completed", conclusion: "success", updated_at: 1 }];

async function world() {
  // A test's second world starts over: the first one's sweep moved the clock.
  at(0);
  const t = convexTest(schema, allModules);
  // No App on the repository, so nothing here asks GitHub for files.
  const { team, user, pr } = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" });
    // Someone waits for each; without an armed trigger nothing is scheduled at all.
    for (const event_type of ["pr_opened", "pr_synchronize", "pr_ready", "pr_review_requested"]) {
      await ctx.db.insert("agent_tasks", { user_id: user, team_id: team, title: "Watch", prompt: "Watch", status: "scheduled", schedule_type: "event", event_filter: { event_type, repository: REPO }, created_at: 1, updated_at: 1 });
    }
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1012, repository: REPO, number: 12, title: "First", body: "", state: "open", draft: false,
      author_github_username: "ana", linked_session_ids: [], created_at: 0, updated_at: 0, head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(1),
    });
    return { team, user, pr };
  });
  let n = 0;
  const deliver = async (event_type: string, action: string | undefined, body: Record<string, unknown>) => {
    const delivery_id = `d-${++n}`;
    await t.mutation(internal.githubWebhooks.storeWebhookEvent, {
      delivery_id, event_type, ...(action ? { action } : {}),
      payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "zed", id: 5 }, ...body }),
    });
    return delivery_id;
  };
  const all = (table: string) => t.run(async (ctx: any) => await ctx.db.query(table).collect()) as Promise<any[]>;
  const event = async (delivery: string) => (await all("github_webhook_events")).find((e) => e.delivery_id === delivery);
  /** Its own job. */
  const job = async (delivery: string) => {
    const e = await event(delivery);
    const p = githubProcessorOf(e.event_type, e.action)!;
    return p.run === "action" ? await t.action(p.fn, { event_id: e._id }) : await t.mutation(p.fn, { event_id: e._id });
  };
  return {
    t, team, user, pr, deliver, all, event, job,
    /** A pull request delivery, `second` seconds in, saying how it stood. */
    pull: (action: string, second: number, over: Record<string, any> = {}, top: Record<string, any> = {}) => deliver("pull_request", action, {
      ...top,
      pull_request: {
        id: 1012, number: 12, title: "First", body: "", state: "open", draft: false, merged: false, merged_at: null, closed_at: null,
        head: { ref: "ana/pr-12", sha: sha(1) }, base: { ref: "main", sha: sha(9) }, user: { login: "ana", id: 6 }, requested_reviewers: [],
        updated_at: time(second), ...over,
      },
    }),
    sweep: async () => { at(3); return (await t.action(internal.lateWebhooks.sweep, {})).events; },
    row: () => t.run(async (ctx: any) => {
      const checks = (await ctx.db.query("pull_request_parts").collect()).find((p: any) => p.part === "checks")?.checks;
      const row = await ctx.db.get(pr);
      return { ...row, checks: checks ?? row.checks };
    }) as Promise<any>,
    setChecks: (checks: any[]) => t.run((ctx) => writePrParts(ctx, pr, { checks })),
    patch: (id: any, fields: any) => t.run((ctx) => ctx.db.patch(id, fields)),
    triggers: async () => ((await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())) as any[])
      .map((j) => j.args[0]?.event_type).filter((e) => typeof e === "string" && e.startsWith("pr_")) as string[],
  };
}

type World = Awaited<ReturnType<typeof world>>;
/** A deploy target read from GitHub's `context`. */
const target = (w: World, context: string) => w.t.run(async (ctx: any) => {
  await ctx.db.insert("deploy_targets", {
    workspace: `team:${w.team}`, team_id: w.team, repository: REPO, name: "web", runs: "push", live: { kind: "github-status", context },
    policy: "auto", paths: [], publisher_user_id: w.user, published_at: 1, updated_at: 1,
  });
});

const head = (n: number) => ({ head: { ref: "ana/pr-12", sha: sha(n) } });
const MERGED = { state: "closed", merged: true, merged_at: time(9), closed_at: time(9), merge_commit_sha: sha(99) };

test("a push left over does not bring back the old head or clear the new head's checks", async () => {
  const w = await world();
  const old = await w.pull("synchronize", 1, head(2));
  await w.job(await w.pull("synchronize", 5, head(3)));
  await w.setChecks(CHECKS);
  expect(await w.sweep()).toBe(1);
  expect(await w.row()).toMatchObject({ head_sha: sha(3), checks: CHECKS });
  expect((await w.event(old)).processed).toBe(true);
});

test("a push whose head came with a later delivery is still told, and leaves the new checks alone", async () => {
  const w = await world();
  await w.setChecks([{ ...CHECKS[0], conclusion: "failure" }]);
  await w.pull("synchronize", 1, head(2));
  await w.job(await w.pull("edited", 5, { ...head(2), title: "Second" }));
  // The old head's checks went with it.
  expect(await w.row()).toMatchObject({ head_sha: sha(2), title: "Second", checks: [] });
  await w.setChecks(CHECKS);
  expect(await w.triggers()).not.toContain("pr_synchronize");
  expect(await w.sweep()).toBe(1);
  expect(await w.row()).toMatchObject({ head_sha: sha(2), title: "Second", checks: CHECKS });
  expect(await w.triggers()).toContain("pr_synchronize");
});

/** CI's own way in: a check run on `n`, folded by the drain. */
const ci = async (w: World, n: number, id: number, conclusion = "success", name = `job ${id}`, pull_requests: { number: number }[] = [{ number: 12 }]) => {
  await w.deliver("check_run", "completed", { check_run: {
    id, name, status: "completed", conclusion, head_sha: sha(n), html_url: `https://ci/${id}`, pull_requests, app: { slug: "other-ci" }, check_suite: { id: 900 + n },
  } });
  // The drain leaves a delivery to settle for a second.
  setSystemTime(new Date(Date.now() + 2_000));
  await w.t.mutation(internal.githubWebhooks.drainCiEvents, { repository: REPO });
};
/** The merge state read from GitHub at `second`, saying head `n`. */
const mergeRead = (w: World, n: number, second: number) => w.t.mutation(internal.prShepherd.applyMergeState, {
  pr_id: w.pr, mergeable: true, head_sha: sha(n), base_sha: sha(9), draft: false, requested_reviewers: [], said_at: Date.parse(time(second)), read_at: Date.now() + 1_000,
});
const names = (row: any) => row.checks.map((c: any) => c.name);

test("a push left over keeps the checks that ran on its own head, whatever brought that head", async () => {
  const brought: Record<string, (w: World) => Promise<unknown>> = {
    "nothing yet": async () => {},
    "a sync in the same second": (w) => w.t.mutation(internal.pull_requests.syncPRFromGitHub, {
      team_id: w.team, github_pr_id: 1012, repository: REPO, number: 12, title: "First", body: "", state: "open", author_github_username: "ana",
      head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(2), created_at: 0, updated_at: Date.parse(time(1)),
    }),
    "a merge state read": (w) => mergeRead(w, 2, 1),
    "an edit": async (w) => w.job(await w.pull("edited", 5, head(2))),
  };
  for (const [how, bring] of Object.entries(brought)) for (const checksFirst of [true, false]) {
    const w = await world();
    await ci(w, 1, 10, "failure");
    await w.pull("synchronize", 1, head(2));
    if (!checksFirst) await bring(w);
    await ci(w, 2, 20);
    await ci(w, 2, 21);
    if (checksFirst) await bring(w);
    await w.sweep();
    const row = await w.row();
    expect([how, checksFirst, row.head_sha, names(row), row.checks_state]).toEqual([how, checksFirst, sha(2), ["job 20", "job 21"], "success"]);
    expect(await w.triggers()).toContain("pr_synchronize");
  }
});

test("pushes left over do not take back a head that a merge state read brought, nor its checks", async () => {
  for (const left of [[2, 3], [2]]) {
    const w = await world();
    for (const n of left) await w.pull("synchronize", n, head(n));
    await w.pull("edited", 2, { ...head(2), title: "Second", draft: true });
    await mergeRead(w, 3, 3);
    await ci(w, 3, 30);
    expect(await w.sweep()).toBe(left.length + 1);
    const row = await w.row();
    expect([left, row.head_sha, names(row), row.checks_state, row.draft]).toEqual([left, sha(3), ["job 30"], "success", false]);
    // The read brought no title, so the edit's still counts.
    if (left.length === 1) expect(row.title).toBe("Second");
  }
});

test("a read GitHub answered from before the last push takes nothing back and is asked again", async () => {
  const w = await world();
  await w.job(await w.pull("synchronize", 5, head(2)));
  await ci(w, 2, 20);
  expect(await mergeRead(w, 1, 1)).toEqual({ retry: true });
  const row = await w.row();
  expect([row.head_sha, row.checks_state, row.mergeable]).toEqual([sha(2), "success", undefined]);
  // GitHub has caught up by the next one.
  expect(await mergeRead(w, 2, 5)).toEqual({ retry: false });
  expect((await w.row()).mergeable).toBe(true);
});

/** Someone waits for these too. */
const watch = (w: World, ...events: string[]) => w.t.run(async (ctx: any) => {
  for (const event_type of events) await ctx.db.insert("agent_tasks", { user_id: w.user, team_id: w.team, title: "Watch", prompt: "Watch", status: "scheduled", schedule_type: "event", event_filter: { event_type, repository: REPO }, created_at: 1, updated_at: 1 });
});
const told = async (w: World) => (await w.triggers()).filter((t) => t.startsWith("pr_check"));
const said = async (w: World) => (await w.all("external_events")).filter((e) => e.kind === "pr_check").map((e) => [e.title, e.sha]);

test("a check that passed on a commit whose push is left over does not turn the head's failure green", async () => {
  const w = await world();
  await watch(w, "pr_check_failed", "pr_checks_green");
  await ci(w, 1, 10, "failure", "test");
  await w.pull("synchronize", 1, head(2), { before: sha(1) });
  await ci(w, 2, 20, "success", "test");
  expect(await w.row()).toMatchObject({ head_sha: sha(1), checks_state: "failure", checks: [{ external_id: "10", conclusion: "failure" }] });
  expect(await told(w)).toEqual(["pr_check_failed"]);
  await w.sweep();
  expect(await w.row()).toMatchObject({ head_sha: sha(2), checks_state: "success", checks: [{ external_id: "20" }] });
  expect(await told(w)).toEqual(["pr_check_failed", "pr_checks_green"]);
  expect(await said(w)).toEqual([["CI failed: test", sha(1)], ["CI passed on PR #12", sha(2)]]);
});

test("a failure on a commit pushed over is not told, and one on a commit whose push is left over is told with that push, once", async () => {
  const w = await world();
  await watch(w, "pr_check_failed", "pr_checks_green");
  await w.job(await w.pull("synchronize", 1, head(2), { before: sha(1) }));
  await ci(w, 1, 10, "failure", "test");
  expect(await said(w)).toEqual([]);
  await w.pull("synchronize", 2, head(3), { before: sha(2) });
  await ci(w, 3, 30, "failure", "test");
  expect(await w.row()).toMatchObject({ head_sha: sha(2), checks: [] });
  expect([await told(w), await said(w)]).toEqual([[], []]);
  await w.sweep();
  expect(await w.row()).toMatchObject({ head_sha: sha(3), checks_state: "failure" });
  expect([await told(w), await said(w)]).toEqual([["pr_check_failed"], [["CI failed: test", sha(3)]]]);

  // The head came with an edit, so its failure was told when it was heard; the push left over does not tell it again.
  const e = await world();
  await watch(e, "pr_check_failed");
  await e.pull("synchronize", 1, head(2), { before: sha(1) });
  await e.job(await e.pull("edited", 2, head(2)));
  await ci(e, 2, 20, "failure", "test");
  await e.sweep();
  expect([await told(e), await said(e)]).toEqual([["pr_check_failed"], [["CI failed: test", sha(2)]]]);
});

test("a check that names no pull request, heard before the push of its commit, is there and told once that is worked off", async () => {
  const w = await world();
  await watch(w, "pr_check_failed", "pr_checks_green");
  await w.pull("synchronize", 1, head(2), { before: sha(1) });
  await ci(w, 2, 20, "failure", "test", []);
  await w.deliver("check_suite", "completed", { check_suite: { id: 77, status: "completed", conclusion: "failure", head_sha: sha(3), pull_requests: [], app: { name: "Scan" } } });
  await ci(w, 2, 21, "success", "build");
  await w.sweep();
  const row = await w.row();
  expect([row.head_sha, names(row).sort(), row.checks_state, await said(w)]).toEqual([sha(2), ["build", "test"], "failure", [["CI failed: test", sha(2)]]]);
  // The suite of the next commit too.
  await w.job(await w.pull("synchronize", 300, head(3), { before: sha(2) }));
  expect([names(await w.row()), (await said(w)).at(-1)]).toEqual([["Scan checks"], ["CI failed: Scan checks", sha(3)]]);
});

test("a failure behind a thousand passed checks and statuses of its commit still counts", async () => {
  const w = await world();
  await watch(w, "pr_check_failed", "pr_checks_green");
  await w.t.run(async (ctx: any) => {
    for (const kind of ["check", "status"]) for (let i = 1000; i < 2100; i++) {
      const check = { name: `${kind} ${i}`, status: "completed", conclusion: i === 2099 ? "failure" : "success", sha: sha(2), updated_at: T0 };
      await ctx.db.insert("github_news", { about: `${kind}:acme/app:${sha(2)}:${i}`, said_at: T0, arrived: 0, heard_at: T0, check });
    }
  });
  await w.job(await w.pull("synchronize", 1, head(2), { before: sha(1) }));
  const row = await w.row();
  expect([row.checks.length, row.checks_state]).toEqual([2200, "failure"]);
  expect((await said(w)).map(([title]: any) => title).sort()).toEqual(["CI failed: check 2099", "CI failed: status 2099"]);
});

test("a commit made the head again has all its checks, those heard while another was the head included", async () => {
  const w = await world();
  await watch(w, "pr_check_failed", "pr_checks_green");
  await ci(w, 1, 9, "failure", "lint");
  await w.job(await w.pull("synchronize", 1, head(2), { before: sha(1) }));
  await w.pull("synchronize", 2, head(1), { before: sha(2) });
  await ci(w, 1, 10, "failure", "test");
  await ci(w, 1, 11, "success", "build");
  expect(await w.row()).toMatchObject({ head_sha: sha(2), checks: [] });
  await w.sweep();
  const row = await w.row();
  expect([row.head_sha, names(row).sort(), row.checks_state]).toEqual([sha(1), ["build", "lint", "test"], "failure"]);
  // What was told of it before is not told again.
  expect(await said(w)).toEqual([["CI failed: lint", sha(1)], ["CI failed: test", sha(1)]]);
});

test("a read that finds the head as it is keeps an older push or edit left over from taking the head or the base back", async () => {
  for (const [action, moves] of [["synchronize", head(2)], ["edited", { ...head(3), base: { ref: "main", sha: sha(8) } }]] as const) {
    const w = await world();
    await w.patch(w.pr, { head_sha: sha(3) });
    await w.pull(action, 1, moves);
    await mergeRead(w, 3, 5);
    await w.sweep();
    expect([action, (await w.row()).head_sha]).toEqual([action, sha(3)]);
    expect((await w.all("pull_request_parts")).find((p) => p.part === "merge")?.base_sha).toBe(sha(9));
  }
});

test("a read GitHub has gone past writes no conflict and tells none", async () => {
  const conflict = (w: World, second: number, read_at: number) => w.t.mutation(internal.prShepherd.applyMergeState, {
    pr_id: w.pr, mergeable: false, mergeable_state: "dirty", behind_by: 4, head_sha: sha(1), base_sha: sha(9), draft: false, requested_reviewers: [], said_at: Date.parse(time(second)), read_at: Date.now() + read_at,
  });
  const merge = async (w: World) => { const r = await w.row(); const p = (await w.all("pull_request_parts")).find((x) => x.part === "merge"); return [r.mergeable, r.mergeable_state, p?.behind_by]; };
  // Overtaken by a push: GitHub is asked again.
  const w = await world();
  await watch(w, "pr_conflict");
  await w.job(await w.pull("synchronize", 5, head(2)));
  expect(await conflict(w, 1, 1_000)).toEqual({ retry: true });
  expect(await merge(w)).toEqual([undefined, undefined, undefined]);
  expect(await w.triggers()).not.toContain("pr_conflict");
  // Overtaken by a later read, which has written it all.
  const r = await world();
  await watch(r, "pr_conflict");
  await r.t.mutation(internal.prShepherd.applyMergeState, { pr_id: r.pr, mergeable: true, mergeable_state: "clean", behind_by: 0, head_sha: sha(1), base_sha: sha(9), draft: false, requested_reviewers: [], said_at: Date.parse(time(1)), read_at: Date.now() + 2_000 });
  expect(await conflict(r, 1, 1_000)).toEqual({ retry: false });
  expect(await merge(r)).toEqual([true, "clean", 0]);
  expect(await r.triggers()).not.toContain("pr_conflict");
  // The next one is GitHub's answer now.
  expect(await conflict(r, 1, 3_000)).toEqual({ retry: false });
  expect(await merge(r)).toEqual([false, "dirty", 4]);
  expect(await r.triggers()).toContain("pr_conflict");
});

test("a check of the old head heard after the new head's does not replace it", async () => {
  const w = await world();
  await w.job(await w.pull("synchronize", 1, head(2)));
  await ci(w, 2, 20, "success", "test");
  await ci(w, 1, 10, "cancelled", "test");
  expect((await w.row()).checks).toMatchObject([{ external_id: "20", conclusion: "success", sha: sha(2) }]);
  // A run started again on the same commit still does.
  await ci(w, 2, 25, "failure", "test");
  expect((await w.row()).checks).toMatchObject([{ external_id: "25", conclusion: "failure" }]);
});

test("a run's own created delivery heard after it finished changes nothing, nor does an earlier run after its re-run", async () => {
  const w = await world();
  await watch(w, "pr_check_failed", "pr_checks_green");
  const created = (id: number) => w.deliver("check_run", "created", { check_run: {
    id, name: "test", status: "queued", conclusion: null, head_sha: sha(1), html_url: `https://ci/${id}`, pull_requests: [{ number: 12 }], app: { slug: "other-ci" }, check_suite: { id: 901 },
  } });
  const drain = async () => { setSystemTime(new Date(Date.now() + 2_000)); await w.t.mutation(internal.githubWebhooks.drainCiEvents, { repository: REPO }); };
  await ci(w, 1, 77, "failure", "test");
  await created(77);
  await drain();
  expect(await w.row()).toMatchObject({ checks_state: "failure", checks: [{ external_id: "77", status: "completed", conclusion: "failure" }] });
  // A re-run has a new number, and counts from its start.
  await created(78);
  await drain();
  expect(await w.row()).toMatchObject({ checks_state: "pending", checks: [{ external_id: "78", status: "queued" }] });
  await ci(w, 1, 78, "success", "test");
  await ci(w, 1, 77, "failure", "test");
  expect(await w.row()).toMatchObject({ checks_state: "success", checks: [{ external_id: "78", conclusion: "success" }] });
  expect(await told(w)).toEqual(["pr_check_failed", "pr_checks_green"]);
});

test("the deploy backfill records a status heard before a target read it, and not one that is older", async () => {
  const w = await world();
  const row = (state: string, second: number) => ({ repository: REPO, sha: sha(1), context: "app - web", state, at: Date.parse(time(second)) });
  const backfill = (r: ReturnType<typeof row>) => w.t.mutation(internal.deployTargets.backfillStatuses, { rows: [r] });
  await w.job(await w.deliver("status", undefined, { sha: sha(1), context: "app - web", state: "success", branches: [{ name: "main" }], created_at: time(5), updated_at: time(5) }));
  await target(w, "app - web");
  expect(await w.all("deploys")).toHaveLength(0);
  at(1);
  expect(await backfill(row("success", 5))).toHaveLength(1);
  expect(await backfill(row("pending", 1))).toHaveLength(0);
  expect((await w.all("deploys")).map((d) => d.status)).toEqual(["live"]);
});

test("an edit left over does not bring back the old title, also within one second", async () => {
  for (const second of [5, 1]) {
    const w = await world();
    await w.pull("edited", 1, { title: "Second", labels: [{ name: "old" }] });
    await w.job(await w.pull("edited", second, { title: "Third", labels: [{ name: "new" }] }));
    expect(await w.sweep()).toBe(1);
    expect(await w.row()).toMatchObject({ title: "Third", labels: [{ name: "new" }] });
  }
});

test("a job that runs after a newer one's keeps the newer news too", async () => {
  const w = await world();
  const old = await w.pull("edited", 1, { title: "Second" });
  await w.job(await w.pull("edited", 5, { title: "Third" }));
  await w.job(old);
  expect((await w.row()).title).toBe("Third");
});

test("in order, every delivery applies", async () => {
  const w = await world();
  await w.pull("edited", 1, { title: "Second" });
  await w.pull("synchronize", 1, { ...head(2), title: "Second" });
  await w.pull("edited", 2, { ...head(2), title: "Third" });
  expect(await w.sweep()).toBe(3);
  expect(await w.row()).toMatchObject({ title: "Third", head_sha: sha(2) });
});

test("a reopening left over does not open a pull request that merged or closed since", async () => {
  for (const [end, state] of [[MERGED, "merged"], [{ state: "closed", closed_at: time(9) }, "closed"]] as const) {
    const w = await world();
    await w.patch(w.pr, { state: "closed", closed_at: 1 });
    await w.pull("reopened", 1);
    await w.job(await w.pull("closed", 9, end));
    expect(await w.sweep()).toBe(1);
    expect((await w.row()).state).toBe(state);
    expect(await w.triggers()).not.toContain("pr_opened");
  }
});

test("a reopening still opens it when only an edit came after", async () => {
  const w = await world();
  await w.patch(w.pr, { state: "closed", closed_at: 1 });
  await w.pull("reopened", 1);
  await w.job(await w.pull("edited", 5, { title: "Second" }));
  expect(await w.sweep()).toBe(1);
  expect(await w.row()).toMatchObject({ state: "open", title: "Second" });
  expect(await w.triggers()).toContain("pr_opened");
});

test("a status that failed while the pull request was closed is told once when it is reopened", async () => {
  const w = await world();
  await watch(w, "pr_check_failed");
  await w.patch(w.pr, { state: "closed", closed_at: 1 });
  await w.job(await w.deliver("status", undefined, { sha: sha(1), context: "lint", state: "failure", branches: [], created_at: time(1), updated_at: time(1) }));
  expect(await said(w)).toEqual([]);
  await w.job(await w.pull("reopened", 5));
  expect(await w.row()).toMatchObject({ state: "open", checks_state: "failure" });
  expect(await told(w)).toEqual(["pr_check_failed"]);
  await w.job(await w.pull("synchronize", 6));
  expect([await told(w), await said(w)]).toEqual([["pr_check_failed"], [["CI failed: lint", sha(1)]]]);
});

test("a close left over does not close what was reopened since, nor undo a merge", async () => {
  const w = await world();
  const old = await w.pull("closed", 1, { state: "closed", closed_at: time(1) });
  await w.job(await w.pull("reopened", 5));
  expect(await w.sweep()).toBe(1);
  expect((await w.row()).state).toBe("open");
  expect((await w.event(old)).processed).toBe(true);

  const m = await world();
  await m.pull("closed", 1, { state: "closed", closed_at: time(1) });
  await m.job(await m.pull("closed", 9, MERGED));
  await m.sweep();
  expect((await m.row()).state).toBe("merged");
});

test("a merge or a close left over still ends the pull request when only a label came after", async () => {
  for (const [end, state] of [[MERGED, "merged"], [{ state: "closed", closed_at: time(9) }, "closed"]] as const) {
    const w = await world();
    await w.pull("closed", 9, end);
    await w.job(await w.pull("labeled", 20, { ...end, title: "Second" }));
    expect((await w.row()).state).toBe("open");
    expect(await w.sweep()).toBe(1);
    expect(await w.row()).toMatchObject({ state, title: "Second" });
  }
});

test("a review request or ready mark left over fires its trigger only while it holds", async () => {
  const w = await world();
  await w.pull("review_requested", 1, { requested_reviewers: [{ login: "bob" }] }, { requested_reviewer: { login: "bob" } });
  await w.pull("ready_for_review", 1);
  await w.job(await w.pull("converted_to_draft", 5, { draft: true, requested_reviewers: [] }));
  expect(await w.sweep()).toBe(2);
  expect(await w.row()).toMatchObject({ draft: true, requested_reviewers: [] });
  expect(await w.triggers()).not.toContain("pr_ready");
  expect(await w.triggers()).not.toContain("pr_review_requested");

  const held = await world();
  await held.pull("review_requested", 1, { requested_reviewers: [{ login: "bob" }] }, { requested_reviewer: { login: "bob" } });
  await held.job(await held.pull("labeled", 1, { requested_reviewers: [{ login: "bob" }] }));
  await held.sweep();
  expect(await held.triggers()).toContain("pr_review_requested");
});

test("a sync from GitHub counts as newer news", async () => {
  const w = await world();
  await w.pull("edited", 1, { title: "Second" });
  await w.t.mutation(internal.pull_requests.syncPRFromGitHub, {
    team_id: w.team, github_pr_id: 1012, repository: REPO, number: 12, title: "Third", body: "", state: "open", author_github_username: "ana",
    head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(3), created_at: 0, updated_at: Date.parse(time(5)),
  });
  await w.sweep();
  expect(await w.row()).toMatchObject({ title: "Third", head_sha: sha(3) });
});

test("a commit status left over does not replace the newer one, on the pull request or the deploy", async () => {
  const w = await world();
  await target(w, "app - web");
  const status = (state: string, second: number, context = "app - web") => w.deliver("status", undefined, { sha: sha(1), context, state, branches: [{ name: "main" }], created_at: time(second), updated_at: time(second) });
  await status("pending", 1);
  await w.job(await status("failure", 5));
  const before = await w.all("deploys");
  expect(before.map((d) => d.status)).toEqual(["failed"]);
  expect(await w.sweep()).toBe(1);
  expect((await w.row()).checks).toMatchObject([{ name: "app - web", status: "completed", conclusion: "failure" }]);
  expect(await w.all("deploys")).toEqual(before);
  // Another context of the same commit has an order of its own.
  await w.job(await status("success", 1, "lint"));
  expect((await w.row()).checks).toHaveLength(2);
});

test("a deployment status left over does not replace the newer one, nor a newer commit's deploy", async () => {
  const w = await world();
  await target(w, "production");
  const status = (w: World, state: string, second: number, commit = 1) => w.deliver("deployment_status", "created", {
    deployment: { id: commit, sha: sha(commit), environment: "production", ref: "main" }, deployment_status: { state, created_at: time(second), updated_at: time(second) },
  });
  await status(w, "in_progress", 1);
  await w.job(await status(w, "failure", 5));
  const before = await w.all("deploys");
  expect(before.map((d) => d.status)).toEqual(["failed"]);
  expect(await w.sweep()).toBe(1);
  expect(await w.all("deploys")).toEqual(before);

  // An older commit's success comes after the next commit went live: that one stays the live deploy.
  const next = await world();
  await target(next, "production");
  await status(next, "success", 1, 2);
  await next.job(await status(next, "success", 5, 3));
  expect(await next.sweep()).toBe(1);
  expect(liveDeployOf(await next.all("deploys"), { target: "web" })?.sha).toBe(sha(3));
});

test("a resolve left over does not close a review thread opened again since, and a later one does", async () => {
  const w = await world();
  const comment = await w.t.run(async (ctx: any) => await ctx.db.insert("review_comments", { github_comment_id: 21, pull_request_id: w.pr, content: "x", resolved: false, created_at: 1 }));
  const thread = (action: string, second: number) => w.deliver("pull_request_review_thread", action, {
    thread: { node_id: "T1", comments: [{ id: 21 }] }, pull_request: { id: 1012, number: 12, head: { ref: "ana/pr-12" }, updated_at: time(0) }, updated_at: time(second),
  });
  await thread("resolved", 1);
  await w.job(await thread("unresolved", 5));
  expect(await w.sweep()).toBe(1);
  expect((await w.all("review_comments")).find((c) => c._id === comment).resolved).toBe(false);
  await w.job(await thread("resolved", 9));
  expect((await w.all("review_comments"))[0].resolved).toBe(true);
});

test("a delivery stored before the order was kept is left alone by the sweep, and holds up nothing", async () => {
  const w = await world();
  const old = await w.pull("edited", 1, { title: "Second" });
  await w.patch((await w.event(old))._id, { about: undefined });
  await w.pull("edited", 5, { title: "Third" });
  expect(await w.sweep()).toBe(1);
  expect((await w.row()).title).toBe("Third");
  expect((await w.event(old)).processed).toBe(false);
});

test("news is forgotten a week after the last of it", async () => {
  const w = await world();
  await w.job(await w.pull("edited", 1, { title: "Second" }));
  expect(await w.all("github_news")).toHaveLength(1);
  at(6 * 24 * 60);
  await w.t.mutation(internal.githubWebhooks.pruneWebhookEvents, {});
  expect(await w.all("github_news")).toHaveLength(1);
  at(8 * 24 * 60);
  await w.t.mutation(internal.githubWebhooks.pruneWebhookEvents, {});
  expect(await w.all("github_news")).toHaveLength(0);
});

test("more news than one page holds is forgotten in one chain, without a delivery left to forget", async () => {
  const w = await world();
  await w.t.run(async (ctx: any) => { for (let i = 0; i < 250; i++) await ctx.db.insert("github_news", { about: `check:x:${i}`, said_at: 1, arrived: 0, heard_at: T0 + i }); });
  at(8 * 24 * 60);
  await w.t.mutation(internal.githubWebhooks.pruneWebhookEvents, {});
  expect(await w.all("github_news")).toHaveLength(50);
  const next = ((await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())) as any[]).filter((j) => j.name.endsWith(":pruneWebhookEvents"));
  expect(next).toHaveLength(1);
  await w.t.mutation(internal.githubWebhooks.pruneWebhookEvents, next[0].args[0]);
  expect(await w.all("github_news")).toHaveLength(0);
});

// The newest delivery shuts out every older one, so each kind has to write all it says.

/** A pull request as GitHub has it after several changes, each of which had a delivery of its own. */
const CHANGED = {
  ...head(2), title: "Second", body: "Fixes ct-1", base: { ref: "release", sha: sha(8) }, draft: true, requested_reviewers: [{ login: "bob" }],
  labels: [{ name: "new" }], assignees: [{ login: "cam" }], auto_merge: { merge_method: "squash", enabled_by: { login: "ana" } },
};
const CHANGED_ROW = {
  head_sha: sha(2), title: "Second", body: "Fixes ct-1", base_ref: "release", draft: true, requested_reviewers: ["bob"],
  labels: [{ name: "new" }], assignees: ["cam"], auto_merge: { merge_method: "squash", enabled_by: "ana" },
};
const CLOSED = { state: "closed", closed_at: time(9) };
const task = (w: World, n: number) => w.t.run(async (ctx: any) => await ctx.db.insert("tasks", {
  short_id: `ct-${n}`, title: `Task ${n}`, status: "in_review", team_id: w.team, workspace: `team:${w.team}`, created_by: w.user, user_id: w.user, created_at: 1, updated_at: 1,
})) as Promise<any>;
const synced = (w: World, second: number, over: Record<string, unknown> = {}) => w.t.mutation(internal.pull_requests.syncPRFromGitHub, {
  team_id: w.team, github_pr_id: 1012, repository: REPO, number: 12, title: "First", body: "", state: "open", author_github_username: "ana",
  head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(1), created_at: 0, updated_at: Date.parse(time(second)), ...over,
});

test("whichever pull request delivery is the newest, all it says is written, and older ones left over change nothing", async () => {
  const kinds: [string, Record<string, any>, string][] = [
    ["synchronize", {}, "open"], ["edited", {}, "open"], ["labeled", {}, "open"], ["review_requested", {}, "open"], ["auto_merge_enabled", {}, "open"],
    ["converted_to_draft", {}, "open"], ["reopened", {}, "open"], ["closed", CLOSED, "closed"], ["closed", MERGED, "merged"],
  ];
  for (const [action, end, state] of kinds) for (const how of ["sweep", "job"]) {
    const w = await world();
    const t1 = await task(w, 1);
    // An older push and an older edit are left over, each with a word that is no longer so.
    const push = await w.pull("synchronize", 1, { ...head(3), title: "Older", labels: [{ name: "older" }] });
    const edit = await w.pull("edited", 2, { ...head(3), title: "Older", body: "Fixes ct-2" });
    await w.job(await w.pull(action, 9, { ...CHANGED, ...end }));
    const check = async (when: string) => {
      const row = await w.row();
      expect({ action, how, when, ...row }).toMatchObject({ action, how, when, ...CHANGED_ROW, state, task_ids: [t1] });
      expect((await w.all("pull_request_parts")).find((p) => p.part === "merge")?.base_sha).toBe(sha(8));
    };
    await check("at once");
    if (how === "sweep") expect(await w.sweep()).toBe(2);
    else { await w.job(edit); await w.job(push); }
    await check("after the older ones");
  }
});

test("a push or an edit left over before a merge or a close: the head and text are there, and the push is told", async () => {
  for (const [end, state] of [[MERGED, "merged"], [CLOSED, "closed"]] as const) for (const how of ["sweep", "job"]) {
    const w = await world();
    const t1 = await task(w, 1);
    await ci(w, 1, 10, "failure");
    const push = await w.pull("synchronize", 1, head(2));
    const edit = await w.pull("edited", 2, { ...head(2), title: "Second", body: "Fixes ct-1" });
    await ci(w, 2, 20);
    await w.job(await w.pull("closed", 9, { ...head(2), ...end, title: "Second", body: "Fixes ct-1" }));
    expect(await w.triggers()).not.toContain("pr_synchronize");
    if (how === "sweep") await w.sweep();
    else { await w.job(push); await w.job(edit); }
    const row = await w.row();
    expect([how, row.state, row.head_sha, row.title, row.body, row.task_ids, names(row)]).toEqual([how, state, sha(2), "Second", "Fixes ct-1", [t1], ["job 20"]]);
    expect((await w.triggers()).filter((t) => t === "pr_synchronize")).toHaveLength(1);
  }
});

test("a merge links and lands the task its branch names, though the edit that would have linked it is left over", async () => {
  const w = await world();
  const t1 = await task(w, 1);
  const branch = { head: { ref: "ct-1-fix", sha: sha(1) } };
  await w.patch(w.pr, { head_ref: "ct-1-fix" });
  await w.pull("edited", 2, branch);
  await w.job(await w.pull("closed", 9, { ...branch, ...MERGED }));
  expect((await w.row()).task_ids).toEqual([t1]);
  expect((await w.t.run((ctx) => ctx.db.get(t1)) as any).landed).toMatchObject({ sha: sha(99), branch: "main" });
});

test("a close or a reopening that changes no state still writes what it says", async () => {
  const w = await world();
  await w.job(await w.pull("closed", 5, CLOSED));
  await w.pull("edited", 6, { ...CLOSED, title: "Second" });
  // Sent a second time by GitHub, later: the end was heard, the title was not.
  await w.job(await w.pull("closed", 9, { ...CLOSED, title: "Second" }));
  expect((await w.row()).title).toBe("Second");

  const m = await world();
  await m.job(await m.pull("closed", 5, MERGED));
  await m.job(await m.pull("reopened", 9, { title: "Second" }));
  expect(await m.row()).toMatchObject({ state: "merged", title: "Second" });
});

test("a push passed over for a head read from GitHub still writes its title, and an edit older than it stays out", async () => {
  const w = await world();
  await mergeRead(w, 3, 5);
  await w.pull("edited", 1, { title: "Older" });
  await w.job(await w.pull("synchronize", 3, { ...head(2), title: "Second" }));
  await w.sweep();
  expect(await w.row()).toMatchObject({ head_sha: sha(3), title: "Second" });
});

test("a read GitHub answered from before a change leaves the draft mark and the reviewers, and a later one brings them", async () => {
  const w = await world();
  await w.job(await w.pull("converted_to_draft", 5, { draft: true, requested_reviewers: [{ login: "bob" }] }));
  await mergeRead(w, 1, 1);
  expect(await w.row()).toMatchObject({ draft: true, requested_reviewers: ["bob"] });
  // Read after the next change, whose own delivery is still to come. An older one does not undo it.
  await w.pull("labeled", 6, { draft: true, requested_reviewers: [{ login: "bob" }], labels: [{ name: "new" }] });
  await mergeRead(w, 1, 7);
  await w.sweep();
  expect(await w.row()).toMatchObject({ draft: false, requested_reviewers: [], labels: [{ name: "new" }] });
});

test("a sync from GitHub brings auto-merge, and the tasks its text names are linked by the edit it overtook", async () => {
  const w = await world();
  const t1 = await task(w, 1);
  await w.pull("edited", 1, { body: "Fixes ct-1" });
  await w.pull("auto_merge_enabled", 2, { body: "Fixes ct-1", auto_merge: { merge_method: "squash", enabled_by: { login: "ana" } } });
  await synced(w, 5, { body: "Fixes ct-1", auto_merge: { merge_method: "squash", enabled_by: "ana" } });
  await w.sweep();
  expect(await w.row()).toMatchObject({ body: "Fixes ct-1", auto_merge: { merge_method: "squash", enabled_by: "ana" }, task_ids: [t1] });
});

test("an inactive deployment records no deploy, so the success left over before it still does", async () => {
  const w = await world();
  await target(w, "production");
  const status = (state: string, second: number) => w.deliver("deployment_status", "created", {
    deployment: { id: 1, sha: sha(1), environment: "production", ref: "main" }, deployment_status: { state, created_at: time(second), updated_at: time(second) },
  });
  await status("success", 1);
  await w.job(await status("inactive", 5));
  expect(await w.all("deploys")).toHaveLength(0);
  expect(await w.sweep()).toBe(1);
  expect((await w.all("deploys")).map((d) => d.status)).toEqual(["live"]);
});

test("a status read by the deploy backfill does not keep the same status off the pull request's checks", async () => {
  const w = await world();
  await target(w, "app - web");
  await w.deliver("status", undefined, { sha: sha(1), context: "app - web", state: "success", branches: [{ name: "main" }], created_at: time(5), updated_at: time(5) });
  at(1);
  await w.t.mutation(internal.deployTargets.backfillStatuses, { rows: [{ repository: REPO, sha: sha(1), context: "app - web", state: "success", at: Date.parse(time(5)) }] });
  await w.sweep();
  expect(await w.row()).toMatchObject({ checks_state: "success", checks: [{ name: "app - web", conclusion: "success" }] });
  expect(await w.all("deploys")).toHaveLength(1);
});

for (const what of ["lint", "Scan checks"]) test(`a ${what === "lint" ? "commit status" : "check suite"} heard before the push of its commit is there once that is worked off, and green is told`, async () => {
  const w = await world();
  await watch(w, "pr_checks_green");
  await ci(w, 1, 10, "failure", "test");
  await w.pull("synchronize", 1, head(2), { before: sha(1) });
  await w.pull("synchronize", 2, head(3), { before: sha(2) });
  if (what === "lint") await w.job(await w.deliver("status", undefined, { sha: sha(3), context: "lint", state: "success", branches: [], created_at: time(3), updated_at: time(3) }));
  else await w.deliver("check_suite", "completed", { check_suite: { id: 77, status: "completed", conclusion: "success", head_sha: sha(3), pull_requests: [{ number: 12 }], app: { name: "Scan" } } });
  setSystemTime(new Date(Date.now() + 2_000));
  await w.t.mutation(internal.githubWebhooks.drainCiEvents, { repository: REPO });
  expect(names(await w.row())).toEqual(["test"]);
  expect(await w.triggers()).not.toContain("pr_checks_green");
  await w.sweep();
  const row = await w.row();
  expect([row.head_sha, names(row), row.checks_state]).toEqual([sha(3), [what], "success"]);
  expect((await w.triggers()).filter((t) => t === "pr_checks_green")).toHaveLength(1);
});

test("a ready mark or a review request left over is not told when a read from GitHub since says it no longer holds", async () => {
  const w = await world();
  await w.pull("ready_for_review", 1);
  await w.pull("review_requested", 2, { requested_reviewers: [{ login: "bob" }] }, { requested_reviewer: { login: "bob" } });
  await w.t.mutation(internal.prShepherd.applyMergeState, { pr_id: w.pr, mergeable: true, head_sha: sha(1), base_sha: sha(9), draft: true, requested_reviewers: [], said_at: Date.parse(time(5)), read_at: Date.now() + 1_000 });
  expect(await w.sweep()).toBe(2);
  expect(await w.row()).toMatchObject({ draft: true, requested_reviewers: [] });
  expect(await w.triggers()).not.toContain("pr_ready");
  expect(await w.triggers()).not.toContain("pr_review_requested");
  // A team is not on the row, so nothing there says the request is over.
  await w.job(await w.pull("review_requested", 3, {}, { requested_team: { name: "core" } }));
  expect(await w.triggers()).toContain("pr_review_requested");
});

test("of two reads from GitHub written in the other order, the later one stands, and the push it saw is still told", async () => {
  const w = await world();
  await w.job(await w.pull("synchronize", 1, head(2)));
  await w.pull("synchronize", 5, head(3));
  const read = (n: number, read_at: number) => w.t.mutation(internal.prShepherd.applyMergeState, {
    pr_id: w.pr, mergeable: true, head_sha: sha(n), base_sha: sha(9), draft: n === 3, requested_reviewers: [], said_at: Date.parse(time(n === 3 ? 5 : 1)), read_at: Date.now() + read_at,
  });
  await read(3, 2_000);
  await read(2, 1_000);
  expect(await w.row()).toMatchObject({ head_sha: sha(3), draft: true });
  await w.sweep();
  expect((await w.row()).head_sha).toBe(sha(3));
  expect((await w.triggers()).filter((t) => t === "pr_synchronize")).toHaveLength(2);
});

test("a sync that GitHub answered before a reopening does not close the pull request, though the reopening changed nothing", async () => {
  const w = await world();
  await w.pull("closed", 5, { state: "closed", closed_at: time(5) });
  await w.job(await w.pull("reopened", 9));
  await synced(w, 5, { state: "closed", closed_at: Date.parse(time(5)) });
  expect((await w.row()).state).toBe("open");
  await w.sweep();
  expect((await w.row()).state).toBe("open");
});
