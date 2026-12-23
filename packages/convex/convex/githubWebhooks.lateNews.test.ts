// A push, a review, an issue or an issue's comment stored after what followed it: it
// waited in the webhook intake, or was sent again (githubMissedDeliveries). The newer event
// is stored and processed first, and what it says must stand.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { pushTime } from "./githubPrPayload";

setDefaultTimeout(60_000);
const REPO = "acme/app";
let worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
  setSystemTime();
});

const PROCESSORS = {
  push: internal.githubWebhooks.processPushEvent,
  pull_request_review: internal.githubWebhooks.processReviewEvent,
  issues: internal.issueSync.onGithubIssue,
  issue_comment: internal.issueSync.onGithubIssueComment,
} as const;

async function world() {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" });
    const workspace = `team:${team}`;
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" });
    await ctx.db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: user });
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, title: "P", status: "active", workspace, created_at: 1, updated_at: 1 });
    await ctx.db.insert("issue_sync_sources", { provider: "github", kind: "github_repo", external_id: REPO, name: "app", project_id: project, user_id: user, team_id: team, workspace, status: "active", auto_spawn: false, push_new_tasks: false, created_at: 1, updated_at: 1 });
    await ctx.db.insert("pull_requests", { team_id: team, github_pr_id: 1, repository: REPO, number: 12, title: "x", body: "", state: "open", author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1, head_ref: "f", base_ref: "main", head_sha: "h" });
  });
  let n = 0;
  const send = async (event_type: keyof typeof PROCESSORS, { repository, ...payload }: Record<string, any>) => {
    const event_id = await t.run((ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${++n}`, event_type, action: payload.action, processed: false, created_at: Date.now(),
      payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main", ...repository }, installation: { id: 7 }, sender: { login: "zed", id: 5 }, ...payload }),
    }));
    return await t.mutation(PROCESSORS[event_type] as any, { event_id });
  };
  const all = (table: any) => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
  // Feed rows of issues are written by a scheduled job, which this file does not run.
  const told = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) => j.name.startsWith("externalEvents")).map((j) => (j.args[0] as any).kind)) as Promise<string[]>;
  const insert = (table: any, row: any) => t.run((ctx) => ctx.db.insert(table, row));
  return { send, all, told, insert };
}

const at = (time: string) => Date.parse(`2026-12-22T${time}Z`);

type Push = { n: number; arrives: string; pushed: string; commits?: number };
/** Push n goes onto push n-1; its last commit is its head and names the task. */
const pushTo = (w: Awaited<ReturnType<typeof world>>) => ({ n, arrives, pushed, commits = 1 }: Push) => {
  setSystemTime(at(arrives));
  const head = (k: number) => `${k}`.repeat(40);
  return w.send("push", {
    ref: "refs/heads/main", before: head(n - 1), after: head(n), pusher: { name: "zed" }, repository: { pushed_at: at(pushed) / 1000 },
    commits: Array.from({ length: commits }, (_, i) => ({
      id: i === commits - 1 ? head(n) : `${n}${i}`.repeat(20), message: i === commits - 1 ? `push ${n} (ct-77)` : `part ${i} of push ${n}`,
      timestamp: "2026-12-22T15:00:00Z", author: { name: "Zed" }, added: [], modified: ["a.ts"], removed: [],
    })),
  });
};

const second: Push = { n: 2, arrives: "16:00:10", pushed: "16:00:05", commits: 3 };
const third: Push = { n: 3, arrives: "16:00:10", pushed: "16:00:09" };
const oneSecond = [{ ...second, pushed: "16:00:09" }, third];
for (const [name, pushes] of Object.entries({
  "a push hours late": [third, { ...second, arrives: "18:00:00" }],
  "5 s apart, the first 9 s on its way and the next 11 s": [{ ...second, arrives: "16:00:14" }, { ...third, pushed: "16:00:10", arrives: "16:00:21" }],
  "one batch": [second, third],
  "one batch, the newer processed first": [third, second],
  "one second": oneSecond,
  "one second, the newer processed first": [...oneSecond].reverse(),
})) test(`main keeps the order its pushes were made in: ${name}`, async () => {
  const w = await world();
  const [{ user_id, team_id, workspace }] = await w.all("projects");
  await w.insert("tasks", { user_id, team_id, workspace, short_id: "ct-77", title: "T", status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1 });
  const push = pushTo(w);
  await push({ n: 1, arrives: "16:00:01", pushed: "16:00:00" });
  for (const one of pushes) await push(one);
  const commits = (await w.all("commits")).sort((a, b) => a.main_at - b.main_at);
  expect(commits.map((c) => c.message)).toEqual(["push 1 (ct-77)", "part 0 of push 2", "part 1 of push 2", "push 2 (ct-77)", "push 3 (ct-77)"]);
  expect(new Set(commits.map((c) => c.main_at)).size).toBe(5);
  expect((await w.all("tasks"))[0].landed.sha).toBe("3".repeat(40));
});

test("a push onto a commit placed by its arrival goes after it", async () => {
  const w = await world();
  await w.insert("commits", { sha: "1".repeat(40), message: "push 1", author_name: "Zed", author_email: "", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, main_at: at("16:00:30") });
  await pushTo(w)({ n: 2, arrives: "16:00:31", pushed: "16:00:05" });
  expect((await w.all("commits")).map((c) => c.main_at)).toEqual([at("16:00:30"), at("16:00:30") + 1]);
});

test("a late tag's release has the time it was pushed", async () => {
  const w = await world();
  setSystemTime(at("18:00:00"));
  await w.send("push", { ref: "refs/tags/v1.0.0", after: "9".repeat(40), commits: [], pusher: { name: "zed" }, repository: { pushed_at: at("16:05:00") / 1000 } });
  expect((await w.all("external_events")).find((e) => e.kind === "release")).toMatchObject({ title: "v1.0.0", created_at: at("16:05:00") });
});

test("a push's time is GitHub's, and its arrival only when GitHub gives none", () => {
  const time = (pushed_at: unknown) => pushTime({ repository: { pushed_at } }, at("17:00:00"));
  expect(time(at("16:59:59") / 1000)).toBe(at("16:59:59"));
  expect(time("2026-12-22T16:00:00Z")).toBe(at("16:00:00"));
  for (const unknown of [undefined, null, "soon"]) expect(time(unknown)).toBe(at("17:00:00"));
});

test("a late review leaves a dismissal and an edited text standing", async () => {
  const w = await world();
  const review = (action: string, id: number, state: string, body: string) => w.send("pull_request_review", {
    action, pull_request: { id: 1, number: 12, user: { login: "ana", id: 100 } },
    review: { id, state, body, user: { login: "bob", id: 6 }, submitted_at: "2026-12-22T16:00:00Z", commit_id: "h", html_url: "u" },
  });
  await review("dismissed", 9, "dismissed", "");
  await review("submitted", 9, "approved", "");
  expect((await w.all("reviews")).map((r) => r.state)).toEqual(["dismissed"]);
  expect((await w.all("pull_requests"))[0].review_decision).not.toBe("approved");

  await review("edited", 10, "commented", "new text");
  await review("submitted", 10, "commented", "old text");
  await review("submitted", 11, "approved", "ship it");
  await review("edited", 11, "approved", "ship it now");
  expect((await w.all("reviews")).slice(1).map((r) => [r.state, r.body])).toEqual([["commented", "new text"], ["approved", "ship it now"]]);
  expect((await w.all("pull_requests"))[0].review_decision).toBe("approved");
});

const issue = (updated: string, extra: Record<string, unknown> = {}) => ({
  id: 1, node_id: "I1", number: 3, title: "Bug", body: "b", labels: [], assignees: [], html_url: "u", state: "open",
  created_at: "2026-12-22T16:00:00Z", updated_at: `2026-12-22T${updated}Z`, ...extra,
});

test("a late opened issue changes nothing on its task, and is still told", async () => {
  const w = await world();
  await w.send("issues", { action: "closed", issue: issue("17:00:00", { state: "closed", state_reason: "completed", title: "Bug, renamed" }) });
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  const task = async () => (await w.all("tasks"))[0];
  expect(await task()).toMatchObject({ status: "done", title: "Bug, renamed", external: { remote_updated_at: at("17:00:00") } });
  expect(await w.told()).toEqual(["issue_closed", "issue_opened"]);
  await w.send("issues", { action: "reopened", issue: issue("18:00:00", { title: "Bug again" }) });
  expect(await task()).toMatchObject({ status: "open", title: "Bug again" });
});

test("a late issue comment leaves its edited text standing", async () => {
  const w = await world();
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  const comment = (action: string, body: string) => w.send("issue_comment", {
    action, issue: issue("16:00:00"), comment: { id: 4, node_id: "C1", body, user: { login: "bob", id: 6 }, created_at: "2026-12-22T16:00:00Z", updated_at: "2026-12-22T16:00:00Z" },
  });
  const texts = async () => (await w.all("task_comments")).map((c) => c.text);
  await comment("edited", "new text");
  await comment("created", "old text");
  expect(await texts()).toEqual(["new text"]);
  await comment("edited", "newer text");
  expect(await texts()).toEqual(["newer text"]);
});
