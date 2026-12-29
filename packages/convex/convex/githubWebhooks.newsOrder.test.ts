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
const ci = async (w: World, n: number, id: number, conclusion = "success", name = `job ${id}`) => {
  await w.deliver("check_run", "completed", { check_run: {
    id, name, status: "completed", conclusion, head_sha: sha(n), html_url: `https://ci/${id}`, pull_requests: [{ number: 12 }], app: { slug: "other-ci" }, check_suite: { id: 900 + n },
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

test("a read GitHub answered from before the last push does not take the head back", async () => {
  const w = await world();
  await w.job(await w.pull("synchronize", 5, head(2)));
  await ci(w, 2, 20);
  await mergeRead(w, 1, 1);
  expect(await w.row()).toMatchObject({ head_sha: sha(2), checks_state: "success", mergeable: true });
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
