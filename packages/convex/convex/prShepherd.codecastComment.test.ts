// A comment a teammate writes in codecast wakes the session that shepherds the pull request, once, whether its GitHub
// copy comes back before or after the wake runs (codeComments.create, prShepherd.wakeForCodecastComment).
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { create, recordMirror } from "./codeComments";
import { processCommentWebhooks } from "./githubWebhooks";
import { wakeForCodecastComment } from "./prShepherd";
import { recordingScheduler, settleWakes, type Scheduled } from "./prWake.testkit";

const OWNER = "user_1", MATE = "user_2", AUTHOR = "user_3", OUTSIDER = "user_4", CONV = "conv_1", PR = "pr_1";
const REPO = "codecast-sh/codecast";
const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);

afterEach(() => setSystemTime());

function world(pr: Record<string, any> = {}, seed: Record<string, any[]> = {}) {
  setSystemTime(T0);
  const scheduled: Scheduled[] = [];
  const db = makeFakeDb({
    users: [
      { _id: OWNER, name: "Olga", github_username: "owner-login" }, { _id: MATE, name: "Sam Vit" },
      { _id: AUTHOR, name: "Ash", github_username: "Ashot" }, { _id: OUTSIDER, name: "Out" },
    ],
    team_memberships: [OWNER, MATE, AUTHOR].map((user_id, i) => ({ _id: `m${i}`, user_id, team_id: "team_1" })),
    github_app_installations: [{ _id: "inst_1", team_id: "team_1", installation_id: 7, account_login: "codecast-sh", repository_selection: "all" }],
    conversations: [{ _id: CONV, user_id: OWNER, team_id: "team_1", session_id: "sess-1", title: "Work" }],
    pull_requests: [{
      _id: PR, team_id: "team_1", repository: REPO, number: 12, title: "Change", state: "open", head_ref: "b", base_ref: "main", head_sha: "abcdef1234567890",
      author_github_username: "ashot", linked_session_ids: [], created_at: 1, updated_at: 2, files: [{ filename: "a.ts", status: "modified" }],
      shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: "task_1", ...pr,
    }],
    agent_tasks: [{
      _id: "task_1", user_id: OWNER, title: "Shepherd PR #12", prompt: "old", status: "scheduled", schedule_type: "event", originating_conversation_id: CONV,
      retry_count: 0, run_count: 0, created_at: 0, mode: "apply",
    }, ...armedTriggerRows("pr_review")],
    github_webhook_events: [], review_comments: [], reviews: [], tasks: [], external_events: [], managed_sessions: [], pending_messages: [],
    ...seed,
  });
  const as = (user: string): any => ({ db, scheduler: recordingScheduler(scheduled), auth: { async getUserIdentity() { return { subject: `${user}|session` }; } } });
  const ctx = as(OWNER);
  const row = () => db._tables.review_comments[0];
  /** What the scheduler does with the wake the comment asked for. Undefined when it asked for none. */
  const runCommentWake = async () => {
    const at = scheduled.findIndex((s) => { try { return getFunctionName(s.reference as any) === "prShepherd:wakeForCodecastComment"; } catch { return false; } });
    if (at < 0) return undefined;
    const [job] = scheduled.splice(at, 1);
    return await (wakeForCodecastComment as any)._handler(ctx, job.args);
  };
  const say = (user: string, over: Record<string, any> = {}) =>
    (create as any)._handler(as(user), { repository: REPO, pull_request_id: PR, content: "please add a test", ...over });
  const settle = async () => { const first = await runCommentWake(); await settleWakes(ctx, scheduled); return first; };
  /** GitHub sends the mirrored copy back, posted by the App. */
  const echo = async (over: Record<string, any> = {}) => {
    row()._creationTime = T0; // the fake database keeps no clock, and an echo is looked for among recent rows
    const line = !!row().file_path;
    db._tables.github_webhook_events.push({
      _id: "event_1", delivery_id: "d1", event_type: line ? "pull_request_review_comment" : "issue_comment", action: "created", processed: false, created_at: 0,
      payload: JSON.stringify({
        action: "created", repository: { full_name: REPO }, issue: { number: 12, pull_request: {} }, pull_request: { number: 12 },
        comment: {
          id: 4242, body: row().content, html_url: "https://github.com/c/4242", created_at: new Date(T0).toISOString(), updated_at: new Date(T0).toISOString(),
          user: { login: "codecast-sh[bot]", type: "Bot" }, author_association: "NONE", ...(line ? { path: row().file_path, line: row().line_number } : {}), ...over,
        },
      }),
    });
    await (processCommentWebhooks as any)._handler(ctx, { limit: 5 });
  };
  const runs = () => db._tables.pull_requests[0].shepherd_wake_count ?? 0;
  const prompt = () => db._tables.agent_tasks[0].prompt as string;
  return { ctx, db, scheduled, row, say, runCommentWake, settle, echo, runs, prompt };
}

describe("a teammate's comment written in codecast", () => {
  test("on the page wakes the session with the words and who wrote them", async () => {
    const w = world();
    await w.say(MATE);
    await w.settle();
    expect(w.runs()).toBe(1);
    expect(w.prompt()).toContain("Woken because someone commented on the pull request: Sam Vit on the pull request");
    expect(w.prompt()).toContain('source="codecast pull request comment by @Sam Vit (codecast teammate)"');
    expect(w.prompt()).toContain("please add a test");
  });

  test("on a line wakes it too, and the comment is listed as waiting for an answer", async () => {
    const w = world();
    await w.say(MATE, { file_path: "a.ts", line_number: 3 });
    await w.settle();
    expect(w.runs()).toBe(1);
    expect(w.prompt()).toContain("Woken because a reviewer left a comment on the code: Sam Vit on a.ts:3");
    expect(w.prompt()).toContain('source="codecast review comment by @Sam Vit (codecast teammate) on a.ts:3"');
  });

  test("on a file of the pull request, written from a source page, wakes it as well", async () => {
    const w = world();
    await w.say(MATE, { pull_request_id: undefined, file_path: "a.ts", line_number: 3 });
    expect(w.row().pull_request_id).toBe(PR);
    await w.settle();
    expect(w.runs()).toBe(1);
  });

  for (const place of [{}, { file_path: "a.ts", line_number: 3 }]) {
    const where = "file_path" in place ? "a line" : "the page";

    test(`on ${where}: its GitHub copy arriving first is the same comment, and the session is woken once`, async () => {
      const w = world();
      await w.say(MATE, place);
      await w.echo();
      expect(w.row().github_comment_id).toBe(4242);
      await w.settle();
      expect(w.db._tables.review_comments).toHaveLength(1);
      expect(w.runs()).toBe(1);
    });

    test(`on ${where}: its GitHub copy arriving after the wake starts nothing`, async () => {
      const w = world();
      await w.say(MATE, place);
      await w.settle();
      await (recordMirror as any)._handler(w.ctx, { comment_id: w.row()._id, github_comment_id: 4242, html_url: "https://github.com/c/4242", pr_id: PR });
      Object.assign(w.db._tables.agent_tasks[0], { status: "scheduled", run_at: undefined, last_run_at: Date.now() });
      await w.echo();
      await w.settle();
      expect(w.db._tables.review_comments).toHaveLength(1);
      expect(w.runs()).toBe(1);
    });
  }
});

describe("what does not wake it", () => {
  const silent = async (w: ReturnType<typeof world>) => {
    await w.settle();
    expect(w.runs()).toBe(0);
    expect(w.prompt()).toBe("old");
  };

  test("the session's owner, and the pull request's author", async () => {
    for (const user of [OWNER, AUTHOR]) {
      const w = world();
      await w.say(user);
      await silent(w);
    }
  });

  test("an agent's comment, a teammate's agent too", async () => {
    const w = world();
    await w.say(MATE, { author_kind: "agent" });
    await silent(w);
  });

  test("a note waiting in a review that was not sent", async () => {
    const w = world();
    await w.say(MATE, { file_path: "a.ts", line_number: 3, pending: true });
    await silent(w);
  });

  test("a writer who has left the pull request's team by the time it runs", async () => {
    const w = world();
    await w.say(MATE);
    w.db._tables.team_memberships = w.db._tables.team_memberships.filter((m: any) => m.user_id !== MATE);
    await silent(w);
  });

  test("a pull request nobody shepherds, and a comment removed before the wake ran", async () => {
    const off = world({ shepherd_enabled: false });
    await off.say(MATE);
    await silent(off);
    const gone = world();
    await gone.say(MATE);
    gone.db._tables.review_comments.length = 0;
    await silent(gone);
  });

  test("a comment that names the session: it got the comment as a message", async () => {
    const w = world();
    await w.say(MATE);
    w.db._tables.pending_messages.push({ _id: "pm_1", conversation_id: CONV, client_id: `code-comment:${w.row()._id}:${CONV}`, status: "pending" });
    expect(await w.runCommentWake()).toEqual({ woken: false, reason: "delivered_directly" });
    await silent(w);
  });
});
