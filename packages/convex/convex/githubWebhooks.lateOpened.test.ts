// A pull request's `opened` that arrives after what followed it: sent again by hand
// (githubMissedDeliveries), or held back while the backend was full. It must not bring a
// merged pull request back to open.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { changeStands } from "./lib/unlandedChange";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const OPENED_AT = "2026-12-22T16:00:00Z";
const MERGED_AT = "2026-12-22T17:00:00Z";
const realFetch = globalThis.fetch;
const env = { id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };
const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
let worlds: Array<ReturnType<typeof convexTest>> = [];

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
});
afterEach(async () => {
  // Side effects are scheduled on real timers: cancel them so none fires inside a later test.
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
  globalThis.fetch = realFetch;
  restore("GITHUB_APP_ID", env.id);
  restore("GITHUB_APP_PRIVATE_KEY", env.key);
});

const pull = (extra: Record<string, unknown> = {}) => ({
  id: 555, number: 12, title: "A change", body: "", draft: false, state: "open", merged_at: null, closed_at: null,
  user: { login: "ana", id: 100 }, head: { sha: "old-head", ref: "fix-thing" }, base: { sha: "base", ref: "main" },
  additions: 1, deletions: 0, changed_files: 1, commits: 1, created_at: OPENED_AT, updated_at: OPENED_AT, ...extra,
});
const merged = pull({ state: "closed", merged: true, merged_at: MERGED_AT, closed_at: MERGED_AT, updated_at: MERGED_AT, head: { sha: "new-head", ref: "fix-thing" } });

/** `onGitHub` is the pull request as GitHub has it now; null is GitHub not answering. */
async function world(onGitHub: Record<string, unknown> | null) {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const team = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    // Someone waits for opened pull requests; without an armed trigger nothing is scheduled at all.
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("agent_tasks", {
      user_id: user, team_id: team, title: "Watch", prompt: "Watch", status: "scheduled", schedule_type: "event", event_filter: { event_type: "pr_opened", repository: REPO }, created_at: 1, updated_at: 1,
    } as any);
    return team;
  });
  globalThis.fetch = (async (input: any) => {
    const { pathname } = new URL(typeof input === "string" ? input : input.url);
    if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    if (pathname === `/repos/${REPO}/pulls/12`) return onGitHub ? Response.json(onGitHub) : new Response("busy", { status: 503 });
    return Response.json([]);
  }) as any;
  const deliver = async (action: "opened" | "closed", pull_request: Record<string, unknown>) => {
    const event_id = await t.run((ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${Math.random()}`, event_type: "pull_request", action, processed: false, created_at: Date.now(),
      payload: JSON.stringify({ action, repository: { full_name: REPO, default_branch: "main" }, sender: { login: "ana", id: 100 }, pull_request }),
    } as any));
    return action === "opened"
      ? t.action(internal.githubWebhooks.processPROpenedEvent, { event_id })
      : t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id });
  };
  const rows = () => t.run((ctx) => ctx.db.query("pull_requests").collect());
  const row = async () => { const [only, ...more] = await rows(); expect(more).toEqual([]); return only as any; };
  const scheduled = (name: string) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) => j.name.includes(name)));
  const openedTriggers = async () => (await scheduled("matchTaskTriggers")).filter((j) => JSON.stringify(j.args).includes("pr_opened"));
  const seed = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("pull_requests", {
    team_id: team, github_pr_id: 555, repository: REPO, number: 12, title: "A new title", body: "", state: "open", head_sha: "new-head", head_ref: "fix-thing", base_ref: "main",
    author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: Date.parse(MERGED_AT), ...fields,
  } as any));
  /** A task on the pull request's branch, approved and waiting for its change to land. */
  const waitingTask = async () => {
    const id = await t.run(async (ctx) => {
      const user = (await ctx.db.query("users").first())!._id;
      return ctx.db.insert("tasks", {
        short_id: "ct-9", title: "Fix", status: "in_review", team_id: team, workspace: `team:${team}`, created_by: user, user_id: user, created_at: 1, updated_at: 1,
        review_verdict: { verdict: "approve", at: 1, waits: true },
      } as any);
    });
    return { id, read: () => t.run(async (ctx) => { const { status, landed } = (await ctx.db.get(id))!; return { status, landed: landed ?? null, stands: await changeStands(ctx, (await ctx.db.get(id))!) }; }) };
  };
  const heard = async () => (await t.run((ctx) => ctx.db.query("external_events").collect())).map((e) => e.kind).sort();
  const told = async (event: string) => (await scheduled("matchTaskTriggers")).filter((j) => JSON.stringify(j.args).includes(event)).length;
  /** Ana's GitHub login is on her account, so what she merges has someone to name in the feed. */
  const linkAna = () => t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("users").first())!._id, { github_username: "ana", github_id: "100" } as any); });
  const setGitHub = (now: Record<string, unknown> | null) => { onGitHub = now; };
  return { t, team, setGitHub, linkAna, deliver, rows, row, scheduled, openedTriggers, seed, waitingTask, heard, told };
}
const onTask = (p: any) => ({ ...p, head: { ...p.head, ref: "ct-9-fix-thing" } });

test("the merge came first and found no row: the late opened stores the pull request as merged", async () => {
  const w = await world(merged);
  expect(await w.deliver("closed", merged)).toMatchObject({ success: false });
  expect(await w.rows()).toEqual([]);
  expect(await w.deliver("opened", pull())).toMatchObject({ success: true });
  expect(await w.row()).toMatchObject({ state: "merged", merged_at: Date.parse(MERGED_AT), head_sha: "new-head" });
  expect(await w.openedTriggers()).toEqual([]);
});

test("the merge came first: the late opened lands its task as the merge would have, once", async () => {
  const w = await world(onTask(merged));
  await w.t.run(async (ctx) => { for (const row of await ctx.db.query("agent_tasks").collect()) await ctx.db.patch(row._id, { event_filter: { event_type: "pr_merged", repository: REPO } }); });
  const task = await w.waitingTask();
  await w.deliver("closed", onTask({ ...merged, merge_commit_sha: "squash" }));
  expect((await task.read()).status).toBe("in_review");
  await w.deliver("opened", onTask(pull()));
  const landed = { status: "done", landed: { sha: "new-head", branch: "main", own_at: Date.parse(MERGED_AT) + 60_000 }, stands: "landed" };
  expect(await task.read()).toMatchObject(landed);
  expect(await w.heard()).toEqual(["pr_merged", "pr_opened"]);
  expect(await w.told("pr_merged")).toBe(1);
  // Held back with the opened, the close itself arrives last: all it tells was told.
  await w.deliver("closed", onTask(merged));
  expect(await task.read()).toMatchObject(landed);
  expect(await w.told("pr_merged")).toBe(1);
});

const orders = <T,>(list: T[]): T[][] => (list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));

test("checks that failed are on the pull request and told once, whichever of them, its opened and a sync comes first", async () => {
  const sha = "old-head";
  for (const others of [[], ["sync"]]) for (const order of orders(["opened", "run", "suite", "status", ...others])) {
    const w = await world(pull());
    await w.t.run(async (ctx) => { for (const row of await ctx.db.query("agent_tasks").collect()) await ctx.db.patch(row._id, { event_filter: { event_type: "pr_check_failed", repository: REPO } }); });
    const stored = async (event_type: string, body: Record<string, unknown>) => ({ event_id: await w.t.run((ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `c-${Math.random()}`, event_type, processed: false, created_at: Date.now(), payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "ci", id: 1 }, ...body }),
    } as any)) });
    const run = (status: string, conclusion: string | null) => ({ check_run: { id: 77, name: "test", status, conclusion, head_sha: sha, html_url: "https://ci/77", pull_requests: [{ number: 12 }], app: { slug: "other-ci" }, check_suite: { id: 9 } } });
    const steps: Record<string, () => Promise<unknown>> = {
      opened: () => w.deliver("opened", pull()),
      // Its own created delivery comes after it finished.
      run: async () => { for (const r of [run("completed", "failure"), run("queued", null)]) await w.t.mutation(internal.githubWebhooks.processCheckRunEvent, await stored("check_run", r)); },
      suite: async () => w.t.mutation(internal.githubWebhooks.processCheckSuiteEvent, await stored("check_suite", { check_suite: { id: 9, status: "completed", conclusion: "failure", head_sha: sha, pull_requests: [{ number: 12 }], app: { name: "Other CI" } } })),
      status: async () => w.t.mutation(internal.githubWebhooks.processStatusEvent, await stored("status", { sha, context: "lint", state: "failure", branches: [], created_at: OPENED_AT, updated_at: OPENED_AT })),
      sync: () => w.t.mutation(internal.pull_requests.syncPRFromGitHub, {
        team_id: w.team, github_pr_id: 555, repository: REPO, number: 12, title: "A change", body: "", state: "open", author_github_username: "ana", head_ref: "fix-thing", base_ref: "main", head_sha: sha,
        created_at: Date.parse(OPENED_AT), updated_at: Date.parse(OPENED_AT),
      }),
    };
    for (const step of order) {
      const before = (await w.heard()).length;
      await steps[step]();
      if (step === "sync") expect([order, (await w.heard()).length]).toEqual([order, before]);
    }
    const row = await w.row();
    const checks = (await w.t.run((ctx) => ctx.db.query("pull_request_parts").collect())).find((p) => p.part === "checks")?.checks ?? [];
    expect([order, row.head_sha, row.checks_state, checks.map((c) => c.name).sort()]).toEqual([order, sha, "failure", ["lint", "test"]]);
    // A suite that came before any run of it stood in for them, and was told as well when the row was there.
    const failures = (await w.t.run((ctx) => ctx.db.query("external_events").collect())).filter((e) => e.kind === "pr_check").map((e) => e.title).filter((t) => t !== "CI failed: Other CI checks").sort();
    expect([order, failures]).toEqual([order, ["CI failed: lint", "CI failed: test"]]);
    if (order.indexOf("run") < order.indexOf("suite")) expect([order, await w.told("pr_check_failed")]).toEqual([order, 2]);
  }
});

test("a push to the task's branch since the merge is not landed by a late opened", async () => {
  const w = await world(onTask(merged));
  const task = await w.waitingTask();
  await w.t.run((ctx) => ctx.db.insert("external_events", {
    team_id: w.team, source: "github", repository: REPO, kind: "commit", title: "More", branch: "ct-9-more", sha: "later", task_id: task.id, task_ids: [task.id], dedupe_key: "commit:later", created_at: Date.parse(MERGED_AT) + 3_600_000,
  } as any));
  await w.deliver("opened", onTask(pull()));
  expect(await task.read()).toMatchObject({ status: "in_review", landed: { sha: "new-head" }, stands: "unlanded" });
});

test("renamed since: the row's tasks are those GitHub's title names now, not the delivery's", async () => {
  for (const onGitHub of [merged, pull({ updated_at: MERGED_AT })]) {
    const dropped = await world({ ...onGitHub, title: "Fix" });
    const cited = await dropped.waitingTask();
    await dropped.deliver("opened", pull({ title: "Fix (ct-9)" }));
    expect((await dropped.row()).task_ids).toBeUndefined();
    expect(await cited.read()).toMatchObject({ status: "in_review", landed: null });
    const added = await world({ ...onGitHub, title: "Fix (ct-9)" });
    const named = await added.waitingTask();
    await added.deliver("opened", pull());
    expect((await added.row()).task_ids).toEqual([named.id]);
  }
  // A row an edit reached first knows the newer text too.
  const stored = await world(null);
  const task = await stored.waitingTask();
  await stored.seed({ title: "Fix" });
  await stored.deliver("opened", pull({ title: "Fix (ct-9)" }));
  expect((await stored.row()).task_ids).toBeUndefined();
  expect((await task.read()).status).toBe("in_review");
});

test("a sync stored the merge without its tasks: the close links and lands them, or the late opened when that close linked none", async () => {
  const landed = { status: "done", landed: { own_at: Date.parse(MERGED_AT) + 60_000 }, stands: "landed" };
  const stored = { state: "merged", head_ref: "ct-9-fix-thing", merged_at: Date.parse(MERGED_AT) };
  const w = await world(onTask(merged));
  const task = await w.waitingTask();
  await w.seed(stored);
  await w.deliver("closed", onTask(merged));
  expect(await task.read()).toMatchObject(landed);
  await w.deliver("opened", onTask(pull()));
  expect(await task.read()).toMatchObject(landed);
  expect(await w.heard()).toEqual(["pr_merged", "pr_opened"]);

  // Closes heard before ct-120903 linked no tasks.
  const before = await world(onTask(merged));
  const waiting = await before.waitingTask();
  const pr = await before.seed(stored);
  await before.t.run((ctx) => ctx.db.insert("external_events", {
    team_id: before.team, source: "github", repository: REPO, kind: "pr_merged", title: "Merged", pr_id: pr, dedupe_key: `pr_merged:${pr}`, created_at: Date.parse(MERGED_AT),
  } as any));
  expect((await waiting.read()).status).toBe("in_review");
  await before.deliver("opened", onTask(pull()));
  expect(await waiting.read()).toMatchObject(landed);
});

test("the team feed tells a merge once: by the opened that stored it, not again after a sync that told it", async () => {
  const first = await world(merged);
  await first.linkAna();
  await first.deliver("opened", pull());
  expect(await first.scheduled("recordTeamActivity")).toHaveLength(1);
  const synced = await world(merged);
  await synced.linkAna();
  await synced.seed({ updated_at: Date.parse(OPENED_AT) });
  await synced.t.mutation(internal.pull_requests.syncPRFromGitHub, {
    team_id: synced.team, github_pr_id: 555, repository: REPO, number: 12, title: "A change", body: "", state: "merged", author_github_username: "ana",
    head_ref: "fix-thing", base_ref: "main", head_sha: "new-head", created_at: Date.parse(OPENED_AT), updated_at: Date.parse(MERGED_AT), merged_at: Date.parse(MERGED_AT),
  });
  expect(await synced.scheduled("recordTeamActivity")).toHaveLength(1);
  await synced.deliver("opened", pull());
  expect(await synced.scheduled("recordTeamActivity")).toHaveLength(1);
  expect(await synced.heard()).toEqual(["pr_merged", "pr_opened"]);
});

test("merged into another branch, or closed without a merge: the end is told, and nothing lands", async () => {
  for (const [onGitHub, kind, row] of [
    [{ ...merged, base: { sha: "base", ref: "stack" } }, "pr_merged", { state: "merged", merged_off_main: true }],
    [{ ...merged, merged: false, merged_at: null }, "pr_closed", { state: "closed" }],
  ] as const) {
    const w = await world(onTask(onGitHub));
    const task = await w.waitingTask();
    await w.deliver("opened", onTask(pull()));
    expect(await w.row()).toMatchObject(row);
    expect(await w.heard()).toEqual([kind, "pr_opened"].sort());
    expect(await task.read()).toMatchObject({ status: "in_review", landed: null });
  }
});

test("a task whose merge is on record stays landed when the opened comes late", async () => {
  const w = await world(onTask(merged));
  const task = await w.waitingTask();
  await w.seed({ head_ref: "ct-9-fix-thing", task_ids: [task.id] });
  await w.deliver("closed", onTask(merged));
  const before = await task.read();
  expect(before).toMatchObject({ status: "done", stands: "landed" });
  await w.deliver("opened", onTask(pull()));
  expect(await task.read()).toEqual(before);
  expect(await w.heard()).toEqual(["pr_merged", "pr_opened"]);
});

test("a row that is merged stays merged, on its own head", async () => {
  const w = await world(merged);
  await w.seed({ state: "merged", merged_at: Date.parse(MERGED_AT) });
  await w.deliver("opened", pull());
  expect(await w.row()).toMatchObject({ state: "merged", head_sha: "new-head", title: "A new title", merged_at: Date.parse(MERGED_AT) });
  expect(await w.openedTriggers()).toEqual([]);
});

test("a row that is open and has moved on keeps its head and title", async () => {
  const w = await world(null);
  await w.seed({});
  await w.deliver("opened", pull());
  expect(await w.row()).toMatchObject({ state: "open", head_sha: "new-head", title: "A new title" });
});

test("late and still open on GitHub: stored open, once, and announced", async () => {
  const w = await world(pull({ title: "Renamed since", updated_at: MERGED_AT }));
  await w.deliver("opened", pull());
  expect(await w.row()).toMatchObject({ state: "open", title: "Renamed since" });
  expect(await w.openedTriggers()).toHaveLength(1);
});

test("GitHub does not answer: nothing is guessed, and a retry stores it once GitHub does", async () => {
  const w = await world(null);
  expect(await w.deliver("opened", pull())).toMatchObject({ success: false });
  expect(await w.rows()).toEqual([]);
  const [retry, ...more] = await w.scheduled("processPROpenedEvent");
  expect(more).toEqual([]);
  w.setGitHub(merged);
  expect(await w.t.action(internal.githubWebhooks.processPROpenedEvent, retry.args[0] as any)).toMatchObject({ success: true });
  expect(await w.row()).toMatchObject({ state: "merged", head_sha: "new-head" });
});

test("GitHub never answers: the comment sweep is not held up, and the resend finds the opened missing", async () => {
  const w = await world(null);
  for (let i = 0; i < 3; i++) await w.deliver("opened", pull());
  const comment = await w.t.run((ctx) => ctx.db.insert("github_webhook_events", {
    delivery_id: "comment", event_type: "issue_comment", action: "created", processed: false, created_at: Date.now(),
    payload: JSON.stringify({ action: "created", repository: { full_name: REPO }, issue: { number: 12, pull_request: {} }, comment: { id: 1, body: "hi" } }),
  } as any));
  // While they wait for their next try.
  await w.t.mutation(internal.githubWebhooks.processCommentWebhooks, { limit: 1 });
  expect((await w.t.run((ctx) => ctx.db.get(comment)))!.processed).toBe(true);

  const stored = () => w.t.run(async (ctx) => (await ctx.db.query("github_webhook_events").collect()).filter((e) => e.event_type === "pull_request"));
  const guids = (await stored()).map((e) => e.delivery_id);
  const missing = () => w.t.query(internal.githubMissedDeliveries.notStored, { guids });
  for (const { _id: event_id } of await stored()) {
    await w.t.action(internal.githubWebhooks.processPROpenedEvent, { event_id, attempt: 3 });
  }
  expect(await missing()).toEqual([]);
  const before = (await w.scheduled("processPROpenedEvent")).length;
  for (const { _id: event_id } of await stored()) {
    await w.t.action(internal.githubWebhooks.processPROpenedEvent, { event_id, attempt: 4 });
  }
  expect((await missing()).sort()).toEqual(guids.sort());
  expect(await w.scheduled("processPROpenedEvent")).toHaveLength(before);
  expect(await w.rows()).toEqual([]);
});

test("an opened that arrives in time is stored from the delivery, even with GitHub not answering", async () => {
  const w = await world(null);
  const now = new Date().toISOString();
  await w.deliver("opened", pull({ created_at: now, updated_at: now }));
  expect(await w.row()).toMatchObject({ state: "open", head_sha: "old-head" });
  expect(await w.openedTriggers()).toHaveLength(1);
});

test("an opened one gets its code change, and stores whose repository its head is in: a fork's branch says its owner", async () => {
  for (const [full_name, branch] of [["Acme/App", "fix-thing"], ["someone/app", "someone:fix-thing"]] as const) {
    const w = await world(null);
    await w.linkAna();
    await w.t.run((ctx) => ctx.db.insert("system_config", { key: "change_minting", value: "on", updated_at: 1 } as any));
    const sent = new Date().toISOString();
    expect(await w.deliver("opened", pull({ created_at: sent, updated_at: sent, head: { sha: "old-head", ref: "fix-thing", repo: { full_name } } }))).toMatchObject({ success: true });
    expect(await w.row()).toMatchObject({ head_repository: full_name.toLowerCase() });
    const changes = await w.t.run((ctx) => ctx.db.query("code_changes").collect());
    expect(changes.map((c) => [c.source, c.repository, c.pr_number, c.branch, c.title, c.workspace])).toEqual([["pr", REPO, 12, branch, "A change", `team:${w.team}`]]);
  }
});
