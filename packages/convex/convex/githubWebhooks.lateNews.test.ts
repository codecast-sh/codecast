// A review, an issue or a comment stored after what followed it: it was held back while the
// backend was full, or sent again (githubMissedDeliveries). The newer event is processed
// first, and what it says must stand.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const REPO = "acme/app";
let worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

const PROCESSORS = {
  pull_request_review: internal.githubWebhooks.processReviewEvent,
  pull_request_review_comment: internal.githubWebhooks.processReviewCommentEvent,
  pull_request_conversation: internal.githubWebhooks.processCommentWebhooks,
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
  const store = (event_type: keyof typeof PROCESSORS, { repository, ...payload }: Record<string, any>) => t.run((ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${++n}`, event_type: event_type === "pull_request_conversation" ? "issue_comment" : event_type, action: payload.action, processed: false, created_at: Date.now(),
      payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main", ...repository }, installation: { id: 7 }, sender: { login: "zed", id: 5 }, ...payload }),
    }));
  const job = (event_type: keyof typeof PROCESSORS, event_id: any) => t.mutation(PROCESSORS[event_type] as any, event_type === "pull_request_conversation" ? {} : { event_id });
  const send = async (event_type: keyof typeof PROCESSORS, payload: Record<string, any>) => job(event_type, await store(event_type, payload));
  const all = (table: any) => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
  // Feed rows of issues are written by a scheduled job, which this file does not run.
  const told = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) => j.name.startsWith("externalEvents")).map((j) => (j.args[0] as any).kind)) as Promise<string[]>;
  const jobs = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).map((j) => j.name)) as Promise<string[]>;
  /** What the missed-delivery count says of sending a comment's `created` again. */
  const resend = async (comment_id: number) => (await t.query(internal.githubMissedDeliveries.verdict, { repository: REPO, number: 12, comment_id })).verdict;
  const patch = (id: any, fields: any) => t.run((ctx) => ctx.db.patch(id, fields));
  return { send, store, job, all, told, jobs, patch, resend };
}

const at = (time: string) => Date.parse(`2026-12-22T${time}Z`);

test("a late review leaves a dismissal and an edited text standing", async () => {
  const w = await world();
  const review = (action: string, id: number, state: string, body: string, updated = "16:00:00") => w.send("pull_request_review", {
    action, pull_request: { id: 1, number: 12, user: { login: "ana", id: 100 } },
    review: { id, state, body, user: { login: "bob", id: 6 }, submitted_at: "2026-12-22T16:00:00Z", updated_at: `2026-12-22T${updated}Z`, commit_id: "h", html_url: "u" },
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

  await review("edited", 12, "commented", null as any);
  await review("submitted", 12, "commented", "taken back");
  expect((await w.all("reviews"))[3].body).toBe("");
  await review("edited", 13, "commented", "third", "16:20:00");
  await review("edited", 13, "commented", "second", "16:10:00");
  await review("submitted", 13, "commented", "first");
  expect((await w.all("reviews"))[4].body).toBe("third");
  await review("edited", 13, "commented", "fourth", "16:30:00");
  expect((await w.all("reviews"))[4].body).toBe("fourth");
  // Both a late first text and a dismissed review leave the queue.
  expect((await w.all("github_webhook_events")).every((e) => e.processed)).toBe(true);
});

test("a late edit of a pull request comment leaves the newer text, a resolved thread takes a newer one", async () => {
  const w = await world();
  const comment = (action: string, body: string, updated: string) => w.send("pull_request_review_comment", {
    action, pull_request: { id: 1, number: 12 },
    comment: { id: 21, body, path: "a.ts", line: 3, side: "RIGHT", commit_id: "h", html_url: "u", user: { login: "bob", id: 6 }, created_at: "2026-12-22T16:00:00Z", updated_at: `2026-12-22T${updated}Z` },
  });
  const row = async () => (await w.all("review_comments"))[0];
  await comment("created", "first", "16:00:00");
  await comment("edited", "third", "16:20:00");
  await comment("edited", "second", "16:10:00");
  expect((await row()).content).toBe("third");
  // Resolving a thread here moves its `updated_at` to our clock.
  await w.patch((await row())._id, { resolved: true, updated_at: at("20:00:00") });
  await comment("edited", "fourth", "16:30:00");
  expect((await row()).content).toBe("fourth");
});

// The conversation of a pull request has comments of its own kind, which only the sweep reads.
for (const kind of ["pull_request_review_comment", "pull_request_conversation"] as const) test(`${kind}: whichever event comes first, the newest text or the deletion stands`, async () => {
  const w = await world();
  const comment = (action: string, id: number, body: string, updated: string) => w.send(kind, {
    action, ...(kind === "pull_request_conversation" ? { issue: { number: 12, pull_request: {} } } : { pull_request: { id: 1, number: 12 } }),
    comment: { id, body, path: "a.ts", line: 3, side: "RIGHT", commit_id: "h", html_url: "u", user: { login: "bob", id: 6 }, created_at: "2026-12-22T16:00:00Z", updated_at: `2026-12-22T${updated}Z` },
  });
  const texts = async () => (await w.all("review_comments")).map((c) => c.content);
  await comment("edited", 21, "third", "16:20:00");
  await comment("edited", 21, "second", "16:10:00");
  await comment("created", 21, "first", "16:00:00");
  expect(await texts()).toEqual(["third"]);

  await comment("deleted", 22, "first", "16:00:00");
  await comment("created", 22, "first", "16:00:00");
  await comment("deleted", 21, "third", "16:20:00");
  await comment("edited", 21, "second", "16:10:00");
  expect(await texts()).toEqual([]);
  expect([await w.resend(22), await w.resend(23)]).toEqual(["deleted since", "send"]);
  expect((await w.all("github_webhook_events")).every((e) => e.processed)).toBe(true);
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

test("an event that changed nothing still holds back the older one behind it", async () => {
  const w = await world();
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  await w.send("issues", { action: "reopened", issue: issue("18:00:00") });
  await w.send("issues", { action: "closed", issue: issue("17:00:00", { state: "closed", state_reason: "completed" }) });
  expect((await w.all("tasks"))[0]).toMatchObject({ status: "open", external: { remote_updated_at: at("18:00:00") } });
});

test("opened and closed in one second, the close first: the task stays closed", async () => {
  const w = await world();
  await w.send("issues", { action: "closed", issue: issue("16:00:00", { state: "closed", state_reason: "completed" }) });
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  expect((await w.all("tasks"))[0].status).toBe("done");
});

test("a deleted issue is not brought back by its own older news", async () => {
  const w = await world();
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  await w.send("issues", { action: "deleted", issue: issue("17:00:00") });
  await w.send("issues", { action: "edited", issue: issue("17:00:00", { title: "Last title" }) });
  expect((await w.all("tasks"))[0]).toMatchObject({ status: "dropped", title: "Bug" });
});

test("a late label does not start a session on an issue that lost it", async () => {
  const w = await world();
  const labels = [{ name: "agent" }];
  await w.patch((await w.all("issue_sync_sources"))[0]._id, { auto_spawn: true });
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  await w.send("issues", { action: "unlabeled", issue: issue("17:00:00") });
  await w.send("issues", { action: "labeled", issue: issue("16:30:00", { labels }) });
  const spawns = async () => (await w.jobs()).filter((name) => name.includes("spawnSessionForTaskInternal")).length;
  expect(await spawns()).toBe(0);
  await w.send("issues", { action: "labeled", issue: issue("18:00:00", { labels }) });
  expect(await spawns()).toBe(1);
});

test("a late issue comment leaves its edited text standing", async () => {
  const w = await world();
  await w.send("issues", { action: "opened", issue: issue("16:00:00") });
  const comment = (action: string, body: string, updated: string) => w.send("issue_comment", {
    action, issue: issue("16:00:00"), comment: { id: 4, node_id: "C1", body, user: { login: "bob", id: 6 }, created_at: "2026-12-22T16:00:00Z", updated_at: `2026-12-22T${updated}Z` },
  });
  const texts = async () => (await w.all("task_comments")).map((c) => c.text);
  await comment("edited", "third", "16:20:00");
  await comment("created", "first", "16:00:00");
  await comment("edited", "second", "16:10:00");
  expect(await texts()).toEqual(["third"]);
  await comment("edited", "fourth", "16:30:00");
  expect(await texts()).toEqual(["fourth"]);
  // Edited to the text already held, so nothing shows, and an older edit then comes late.
  await comment("edited", "fourth", "16:50:00");
  await comment("edited", "in between", "16:40:00");
  expect(await texts()).toEqual(["fourth"]);
});

for (const kind of ["pull_request_review", "pull_request_review_comment"] as const) test(`${kind}: of two edits within one second, or with no time named, the one sent last stands though its job runs first`, async () => {
  const w = await world();
  let id = 30;
  // [text, time] as GitHub sent them; the later one's job runs first.
  for (const [older, newer] of [["16:10:00", "16:10:00"], [undefined, "16:10:00"], ["16:10:00", undefined], [undefined, undefined]]) {
    id++;
    const payload = (body: string, time?: string) => ({
      action: "edited", pull_request: { id: 1, number: 12, user: { login: "ana", id: 100 } },
      [kind === "pull_request_review" ? "review" : "comment"]: {
        id, state: "commented", body, path: "a.ts", line: 3, side: "RIGHT", commit_id: "h", html_url: "u", user: { login: "bob", id: 6 }, submitted_at: "2026-12-22T16:00:00Z", created_at: "2026-12-22T16:00:00Z",
        ...(time ? { updated_at: `2026-12-22T${time}Z` } : {}),
      },
    });
    if (kind === "pull_request_review_comment" && !(older && newer)) continue;
    const first = await w.store(kind, payload("old", older));
    const second = await w.store(kind, payload("new", newer));
    await w.job(kind, second);
    await w.job(kind, first);
    const row = kind === "pull_request_review" ? (await w.all("reviews")).find((r) => r.github_review_id === id).body : (await w.all("review_comments")).find((r) => r.github_comment_id === id).content;
    expect([older, newer, row]).toEqual([older, newer, "new"]);
    // One sent after both still counts.
    await w.send(kind, payload("newest", newer));
    const after = kind === "pull_request_review" ? (await w.all("reviews")).find((r) => r.github_review_id === id).body : (await w.all("review_comments")).find((r) => r.github_comment_id === id).content;
    expect([older, newer, after]).toEqual([older, newer, "newest"]);
  }
});
