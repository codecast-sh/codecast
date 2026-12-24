// An ordinary comment on the pull request page (issue_comment) wakes the
// shepherd under the same rule as a line comment or a review.
import { describe, expect, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { processCommentWebhooks } from "./githubWebhooks";

const CONV = "conv_1" as any;
const PR = "pr_1" as any;
const TASK = "agent_tasks_seed" as any;

function context(over: Record<string, any> = {}, seed: Record<string, any[]> = {}, pr: Record<string, any> = {}) {
  const payload = {
    action: "created",
    repository: { full_name: "codecast-sh/codecast" },
    issue: { number: 12, pull_request: {} },
    comment: {
      id: 4242,
      body: "please add a test for the retry path",
      html_url: "https://github.com/c/4242",
      created_at: "2026-09-03T10:00:00Z",
      updated_at: "2026-09-03T10:00:00Z",
      user: { login: "samvit" },
      author_association: "MEMBER",
      ...over,
    },
  };
  const db = makeFakeDb({
    github_webhook_events: [
      { _id: "event_1", delivery_id: "d1", event_type: "issue_comment", action: "created", payload: JSON.stringify(payload), processed: false, created_at: 0 },
    ],
    pull_requests: [{
      _id: PR, team_id: "team_1", repository: "codecast-sh/codecast", number: 12, title: "Make pushes first class", state: "open",
      head_ref: "feat/x", base_ref: "main", head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [],
      created_at: 1, updated_at: 2, shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: TASK, ...pr,
    }],
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "Git backend" }],
    agent_tasks: [
      { _id: TASK, user_id: "user_1", title: "Shepherd PR #12", prompt: "old", status: "scheduled", schedule_type: "event",
        originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply" },
      ...armedTriggerRows("pr_review"),
    ],
    github_app_installations: [],
    external_events: [],
    reviews: [],
    review_comments: [],
    tasks: [],
    ...seed,
  });
  return { db, scheduler: { async runAfter() {}, async runAt() {} } } as any;
}

const run = (ctx: any) => (processCommentWebhooks as any)._handler(ctx, { limit: 5 });
const prompt = (ctx: any) => ctx.db._tables.agent_tasks[0].prompt as string;

describe("issue_comment.created", () => {
  test("a person with a role wakes the session, and the prompt carries the fenced text with its author", async () => {
    const ctx = context();
    const out = await run(ctx);
    expect(out.results[0].status).toBe("processed");
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(prompt(ctx)).toContain("Woken because someone commented on the pull request: samvit on the pull request");
    expect(prompt(ctx)).toContain('source="GitHub pull request comment by @samvit (author_association MEMBER)"');
    expect(prompt(ctx)).toContain("please add a test for the retry path");
    expect(ctx.db._tables.pull_requests[0].shepherd_last_wake_reason).toBe("issue_comment_created");
  });

  test("a comment from someone without a role is stored and wakes nobody", async () => {
    const ctx = context({ author_association: "NONE" });
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(prompt(ctx)).toBe("old");
  });

  test("a bot and the pull request's author wake nobody", async () => {
    for (const user of [{ login: "helper[bot]", type: "Bot" }, { login: "Ashot" }]) {
      const ctx = context({ user, author_association: "OWNER" });
      await run(ctx);
      expect(ctx.db._tables.review_comments).toHaveLength(1);
      expect(prompt(ctx)).toBe("old");
    }
  });

  test("a comment the session wrote through its owner's account wakes nobody, on someone else's pull request", async () => {
    const ctx = context({ user: { login: "SamVit" } }, { users: [{ _id: "user_1", github_username: "samvit" }] });
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(prompt(ctx)).toBe("old");
  });

  test("a comment marked as codecast's is not stored and wakes nobody", async () => {
    const ctx = context({ body: "ok\ncodecast_comment_id: c1" });
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(0);
    expect(prompt(ctx)).toBe("old");
  });

  test("a redelivery does not wake twice", async () => {
    const ctx = context();
    await run(ctx);
    const wakes = ctx.db._tables.pull_requests[0].shepherd_wake_count;
    ctx.db._tables.github_webhook_events[0].processed = false;
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(ctx.db._tables.pull_requests[0].shepherd_wake_count).toBe(wakes);
  });

  test("a closed pull request and a paused shepherd stay quiet, the comment is still stored", async () => {
    for (const over of [{ state: "closed" }, { shepherd_enabled: false }]) {
      const ctx = context({}, {}, over);
      await run(ctx);
      expect(ctx.db._tables.review_comments).toHaveLength(1);
      expect(prompt(ctx)).toBe("old");
    }
  });

  test("a shepherd that is mid-run is retried later, not woken now", async () => {
    const ctx = context({}, { agent_tasks: [
      { _id: TASK, user_id: "user_1", title: "Shepherd PR #12", prompt: "old", status: "running", schedule_type: "event",
        originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply" },
    ] });
    await run(ctx);
    expect(prompt(ctx)).toBe("old");
    expect(ctx.db._tables.pull_requests[0].shepherd_pending_reasons).toEqual(["issue_comment_created"]);
  });

  test("a comment on an issue that is not a pull request is ignored", async () => {
    const ctx = context();
    const payload = JSON.parse(ctx.db._tables.github_webhook_events[0].payload);
    delete payload.issue.pull_request;
    ctx.db._tables.github_webhook_events[0].payload = JSON.stringify(payload);
    const out = await run(ctx);
    expect(out.results[0].status).toBe("no-op");
    expect(prompt(ctx)).toBe("old");
  });
});
