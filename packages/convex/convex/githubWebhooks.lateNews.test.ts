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
  return { send, all, told };
}

const at = (time: string) => Date.parse(`2026-12-22T${time}Z`);

test("a late push goes behind the pushes that followed it, and so does a late tag", async () => {
  const w = await world();
  const push = (arrives: string, pushed: string, n: number) => {
    setSystemTime(at(arrives));
    return w.send("push", {
      ref: "refs/heads/main", after: `${n}`.repeat(40), pusher: { name: "zed" }, repository: { pushed_at: at(pushed) / 1000 },
      commits: [{ id: `${n}`.repeat(40), message: `change ${n}`, timestamp: "2026-12-22T15:00:00Z", author: { name: "Zed" }, added: [], modified: ["a.ts"], removed: [] }],
    });
  };
  await push("16:00:01.500", "16:00:00", 1);
  await push("16:20:01.500", "16:20:00", 3);
  await push("18:00:00", "16:10:00", 2);
  const order = (await w.all("commits")).sort((a, b) => a.main_at - b.main_at).map((c) => [c.message, c.main_at]);
  expect(order).toEqual([["change 1", at("16:00:01.500")], ["change 2", at("16:10:00")], ["change 3", at("16:20:01.500")]]);

  await w.send("push", { ref: "refs/tags/v1.0.0", after: "9".repeat(40), commits: [], pusher: { name: "zed" }, repository: { pushed_at: at("16:05:00") / 1000 } });
  expect((await w.all("external_events")).find((e) => e.kind === "release")).toMatchObject({ title: "v1.0.0", created_at: at("16:05:00") });
});

test("a push's time is its arrival unless it came late, whatever form GitHub's time has", () => {
  const time = (pushed_at: unknown, arrived: string) => pushTime({ repository: { pushed_at } }, at(arrived));
  expect(time(at("16:00:00") / 1000, "16:00:09")).toBe(at("16:00:09"));
  expect(time(at("16:00:00") / 1000, "17:00:00")).toBe(at("16:00:00"));
  expect(time("2026-12-22T16:00:00Z", "17:00:00")).toBe(at("16:00:00"));
  for (const unknown of [undefined, null, "soon"]) expect(time(unknown, "17:00:00")).toBe(at("17:00:00"));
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
