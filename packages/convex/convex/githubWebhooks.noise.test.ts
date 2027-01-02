// What only the "everything" choice hears from GitHub: bots, an approval with no text, edited words. Under "work"
// (the default) none of it wakes the session, and in both the session's own words never do.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { processCommentWebhooks, processReviewCommentEvent, processReviewEvent } from "./githubWebhooks";
import { wake } from "./prShepherd";
import { recordingScheduler, settleWakes, type Scheduled } from "./prWake.testkit";

const CONV = "conv_1" as any;
const PR = "pr_1" as any;
const TASK = "agent_tasks_seed" as any;
const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);
const WHEN = "2026-09-03T10:00:00Z";

afterEach(() => { setSystemTime(); delete process.env.GITHUB_APP_SLUG; });

function world(event: { type: string; action: string; payload: any }, wakes: "work" | "everything", seed: Record<string, any[]> = {}) {
  const scheduled: Scheduled[] = [];
  const db = makeFakeDb({
    github_webhook_events: [{ _id: "event_1", delivery_id: "d1", event_type: event.type, action: event.action, payload: JSON.stringify(event.payload), processed: false, created_at: 0 }],
    pull_requests: [{
      _id: PR, team_id: "team_1", repository: "codecast-sh/codecast", number: 12, title: "Make pushes first class", state: "open", head_ref: "feat/x", base_ref: "main",
      head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [], created_at: 1, updated_at: 2,
      shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: TASK, shepherd_wakes: wakes,
    }],
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "Git backend" }],
    users: [{ _id: "user_1", github_username: "owner-login" }],
    agent_tasks: [
      { _id: TASK, user_id: "user_1", title: "Shepherd PR #12", prompt: "old", status: "scheduled", schedule_type: "event", originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply" },
      ...armedTriggerRows("pr_review", "pr_approved", "pr_changes_requested"),
    ],
    github_app_installations: [], external_events: [], reviews: [], review_comments: [], tasks: [],
    ...seed,
  });
  const ctx: any = { db, scheduler: recordingScheduler(scheduled), _scheduled: scheduled };
  const queued = () => scheduled.filter((s) => s.args.pr_id);
  return { ctx, db, queued, prompt: () => db._tables.agent_tasks[0].prompt as string, row: () => db._tables.pull_requests[0] };
}

const issueComment = (user: any, over: Record<string, any> = {}) => ({
  repository: { full_name: "codecast-sh/codecast" }, issue: { number: 12, pull_request: {} },
  comment: { id: 4242, body: "lint is red", html_url: "https://github.com/c/4242", created_at: WHEN, updated_at: WHEN, user, author_association: "NONE", ...over },
});
const lineComment = (user: any, over: Record<string, any> = {}) => ({
  repository: { full_name: "codecast-sh/codecast" }, pull_request: { number: 12, id: 555 },
  comment: { id: 5252, body: "nit", path: "src/a.ts", line: 3, html_url: "https://github.com/c/5252", created_at: WHEN, updated_at: WHEN, user, author_association: "NONE", commit_id: "abc", ...over },
});
const review = (user: any, state: string, body: string | undefined, association = "NONE") => ({
  repository: { full_name: "codecast-sh/codecast" }, pull_request: { number: 12, id: 555 },
  review: { id: 77, state, body, commit_id: "abc", html_url: "https://github.com/r/77", submitted_at: WHEN, user, author_association: association },
});

const bot = { login: "review-bot[bot]", type: "Bot" };
const member = { login: "samvit", type: "User" };

async function deliver(w: ReturnType<typeof world>, kind: "comments" | "review" | "line") {
  const fn = kind === "comments" ? processCommentWebhooks : kind === "review" ? processReviewEvent : processReviewCommentEvent;
  await (fn as any)._handler(w.ctx, kind === "comments" ? { limit: 5 } : { event_id: "event_1" });
}

describe("a bot's words", () => {
  test.each([
    ["an ordinary comment", "comments", "issue_comment", "created", () => issueComment(bot)],
    ["a line comment", "line", "pull_request_review_comment", "created", () => lineComment(bot)],
    ["a review", "review", "pull_request_review", "submitted", () => review(bot, "commented", "found 3 issues")],
  ] as const)("%s wakes an 'everything' session as news, and a 'work' session not at all", async (_name, kind, type, action, payload) => {
    setSystemTime(T0);
    const everything = world({ type, action, payload: payload() }, "everything");
    await deliver(everything, kind);
    expect(everything.row().shepherd_pending_reasons).toEqual(["bot_activity"]);
    await settleWakes(everything.ctx, everything.ctx._scheduled);
    expect(everything.prompt()).toContain("Woken because a bot reviewed or commented");

    const work = world({ type, action, payload: payload() }, "work");
    await deliver(work, kind);
    expect(work.queued()).toHaveLength(0);
    expect(work.row().shepherd_pending_reasons ?? []).toEqual([]);
    expect(work.prompt()).toBe("old");
  });

  test("codecast's own App bot never wakes it: that is what the session's words look like when they come back", async () => {
    setSystemTime(T0);
    process.env.GITHUB_APP_SLUG = "our-app";
    for (const [kind, type, action, payload] of [
      ["comments", "issue_comment", "created", issueComment({ login: "our-app[bot]", type: "Bot" })],
      ["line", "pull_request_review_comment", "created", lineComment({ login: "Our-App[bot]", type: "Bot" })],
      ["review", "pull_request_review", "submitted", review({ login: "our-app[bot]", type: "Bot" }, "commented", "done")],
    ] as const) {
      const w = world({ type, action, payload }, "everything");
      await deliver(w, kind);
      expect(w.queued()).toHaveLength(0);
      expect(w.prompt()).toBe("old");
    }
  });

  test("the session's own account never wakes it, in either choice", async () => {
    setSystemTime(T0);
    for (const wakes of ["work", "everything"] as const) {
      const w = world({ type: "issue_comment", action: "created", payload: issueComment({ login: "Owner-Login", type: "User" }, { author_association: "MEMBER" }) }, wakes);
      await deliver(w, "comments");
      expect(w.queued()).toHaveLength(0);
    }
  });
});

describe("an approval with no text", () => {
  test.each([[undefined], [""], ["  \n"]])("from a person with a role (%j) wakes an 'everything' session as news, never a 'work' one", async (body) => {
    setSystemTime(T0);
    const everything = world({ type: "pull_request_review", action: "submitted", payload: review(member, "approved", body, "MEMBER") }, "everything");
    await deliver(everything, "review");
    expect(everything.row().shepherd_pending_reasons).toEqual(["approved"]);
    await settleWakes(everything.ctx, everything.ctx._scheduled);
    expect(everything.prompt()).toContain("Woken because a reviewer approved without a comment");

    const work = world({ type: "pull_request_review", action: "submitted", payload: review(member, "approved", body, "MEMBER") }, "work");
    await deliver(work, "review");
    expect(work.queued()).toHaveLength(0);
  });

  test("from a person with no role wakes nobody", async () => {
    setSystemTime(T0);
    const w = world({ type: "pull_request_review", action: "submitted", payload: review(member, "approved", undefined, "NONE") }, "everything");
    await deliver(w, "review");
    expect(w.queued()).toHaveLength(0);
  });

  test("with text is work, as before, in both choices", async () => {
    setSystemTime(T0);
    for (const wakes of ["work", "everything"] as const) {
      const w = world({ type: "pull_request_review", action: "submitted", payload: review(member, "approved", "Looks right, one nit", "MEMBER") }, wakes);
      await deliver(w, "review");
      expect(w.row().shepherd_pending_reasons).toEqual(["review_submitted"]);
    }
  });
});

describe("an edited comment", () => {
  const row = (over: Record<string, any> = {}) => ({ _id: "rc_1", pull_request_id: PR, github_comment_id: 4242, content: "old words", resolved: false, created_at: 1, author_github_username: "samvit", ...over });

  test("wakes an 'everything' session as news when a person with a role or a bot edits it, a 'work' session never", async () => {
    setSystemTime(T0);
    for (const [user, association] of [[member, "MEMBER"], [bot, "NONE"]] as const) {
      const everything = world({ type: "issue_comment", action: "edited", payload: issueComment(user, { author_association: association, body: "new words" }) }, "everything", { review_comments: [row()] });
      await deliver(everything, "comments");
      expect(everything.row().shepherd_pending_reasons).toEqual([user === bot ? "bot_activity" : "words_edited"]);

      const work = world({ type: "issue_comment", action: "edited", payload: issueComment(user, { author_association: association, body: "new words" }) }, "work", { review_comments: [row()] });
      await deliver(work, "comments");
      expect(work.queued()).toHaveLength(0);
      expect(work.db._tables.review_comments[0].content).toBe("new words");
    }
  });

  test("a line comment edited the same way", async () => {
    setSystemTime(T0);
    const w = world({ type: "pull_request_review_comment", action: "edited", payload: lineComment(member, { id: 4242, author_association: "COLLABORATOR", body: "reworded" }) }, "everything", { review_comments: [row({ file_path: "src/a.ts", line_number: 3 })] });
    await (processCommentWebhooks as any)._handler(w.ctx, { limit: 5 });
    expect(w.row().shepherd_pending_reasons).toEqual(["words_edited"]);
  });

  test("by the session's own account, by a person with no role, or on a pull request nobody shepherds wakes nobody", async () => {
    setSystemTime(T0);
    const own = world({ type: "issue_comment", action: "edited", payload: issueComment({ login: "owner-login", type: "User" }, { author_association: "MEMBER" }) }, "everything", { review_comments: [row()] });
    await deliver(own, "comments");
    expect(own.queued()).toHaveLength(0);
    const stranger = world({ type: "issue_comment", action: "edited", payload: issueComment(member, { author_association: "NONE" }) }, "everything", { review_comments: [row()] });
    await deliver(stranger, "comments");
    expect(stranger.queued()).toHaveLength(0);
    const off = world({ type: "issue_comment", action: "edited", payload: issueComment(member, { author_association: "MEMBER" }) }, "everything", { review_comments: [row()] });
    off.row().shepherd_enabled = false;
    await deliver(off, "comments");
    expect(off.queued()).toHaveLength(0);
  });
});

test("a textless approval a teammate sent through codecast waits for codecast's own delivery and stands down when it finds it", async () => {
  setSystemTime(T0);
  const w = world({ type: "pull_request_review", action: "submitted", payload: review(member, "approved", undefined, "MEMBER") }, "everything", {
    users: [{ _id: "user_1", github_username: "owner-login" }, { _id: "user_2", github_username: "samvit" }],
  });
  await deliver(w, "review");
  const delayed = w.ctx._scheduled.find((s: Scheduled) => s.args.unless_delivered_review === 77);
  expect(delayed?.delay).toBe(20_000);
  expect(w.row().shepherd_pending_reasons ?? []).toEqual([]);
  w.db._tables.reviews[0].session_delivered_at = 5;
  expect(await (wake as any)._handler(w.ctx, delayed!.args)).toEqual({ woken: false, reason: "delivered_directly" });
  expect(w.queued().filter((s: Scheduled) => s !== delayed)).toHaveLength(0);
});

test("under 'work' a textless approval from a teammate with a codecast account schedules nothing, not even the wait for codecast's delivery", async () => {
  setSystemTime(T0);
  const w = world({ type: "pull_request_review", action: "submitted", payload: review(member, "approved", undefined, "MEMBER") }, "work", {
    users: [{ _id: "user_1", github_username: "owner-login" }, { _id: "user_2", github_username: "samvit" }],
  });
  await deliver(w, "review");
  expect(w.queued()).toHaveLength(0);
});
