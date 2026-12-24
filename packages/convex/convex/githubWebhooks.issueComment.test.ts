// An ordinary comment on the pull request page (issue_comment) wakes the
// shepherd under the same rule as a line comment or a review.
import { describe, expect, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { processCommentWebhooks } from "./githubWebhooks";
import { wake, wakeShepherd } from "./prShepherd";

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
  // A scheduler that remembers what was asked, with the virtual time it is due.
  const queue: Array<{ due: number; ref: any; args: any }> = [];
  const ctx: any = { db, _queue: queue, _now: 0 };
  ctx.scheduler = { async runAfter(delay: number, ref: any, args: any) { queue.push({ due: ctx._now + delay, ref, args }); }, async runAt() {} };
  return ctx;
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

  test("the link and the face are stored beside the text, and nothing that decides who may edit it", async () => {
    const ctx = context({ user: { login: "samvit", avatar_url: "https://a/s" } });
    await run(ctx);
    expect(ctx.db._tables.review_comments[0]).toMatchObject({
      html_url: "https://github.com/c/4242", author_avatar_url: "https://a/s", author_github_username: "samvit", codecast_origin: false,
    });
    expect(ctx.db._tables.review_comments[0].author_kind).toBeUndefined();
    expect(prompt(ctx)).toContain("https://github.com/c/4242");
  });

  test("the echo of a comment a teammate wrote in codecast, back before its GitHub id is recorded, is stored but wakes nobody", async () => {
    const ctx = context({ body: "please add a test for the retry path" }, {
      review_comments: [{ _id: "rc_mine", pull_request_id: PR, codecast_origin: true, content: "please add a test for the retry path", resolved: false, created_at: 1, author_user_id: "user_9" }],
    });
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(2);
    expect(prompt(ctx)).toBe("old");
  });

  test("the same words from a person on GitHub still wake once the codecast row has its id", async () => {
    const ctx = context({}, {
      review_comments: [{ _id: "rc_mine", pull_request_id: PR, codecast_origin: true, github_comment_id: 1, content: "please add a test for the retry path", resolved: false, created_at: 1 }],
    });
    await run(ctx);
    expect(prompt(ctx)).toContain("Woken because someone commented");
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

describe("what the prompt holds once the comment has woken the session", () => {
  const rc = (over: Record<string, any>) => ({ pull_request_id: PR, resolved: false, author_association: "MEMBER", author_github_username: "samvit", codecast_origin: false, ...over });

  test("a comment that arrived while the session ran survives the session answering an older one", async () => {
    // Last wake handed over at 1000. A was stored before it. B was dated 900 by GitHub but reached us at 1500,
    // while the session ran. The session answered A on GitHub at 2000. The delayed wake builds at 2100.
    const ctx = context({}, {
      review_comments: [
        rc({ _id: "A", github_comment_id: 1, content: "ask A", created_at: 500, _creationTime: 500 }),
        rc({ _id: "B", github_comment_id: 2, content: "ask B", created_at: 900, _creationTime: 1500, html_url: "https://github.com/c/2" }),
        rc({ _id: "ans", github_comment_id: 3, content: "done with A", created_at: 2000, _creationTime: 2000, author_github_username: "Ashot", author_association: "OWNER" }),
      ],
    }, { shepherd_last_wake_at: 1000 });
    await wakeShepherd(ctx, PR, "issue_comment_created", "samvit on the pull request");
    const text = prompt(ctx);
    expect(text).toContain("ask B");
    expect(text).toContain("https://github.com/c/2");
    expect(text).not.toContain("ask A");
    expect(text).not.toContain("done with A");
  });

  test("the session owner's own page comments are never listed as asks on someone else's pull request", async () => {
    const ctx = context({}, {
      users: [{ _id: "user_1", github_username: "Owner-Login" }],
      review_comments: [
        rc({ _id: "mine", github_comment_id: 1, content: "my note to myself", created_at: 500, author_github_username: "owner-login" }),
        rc({ _id: "theirs", github_comment_id: 2, content: "their ask", created_at: 600 }),
      ],
    }, { author_github_username: "someone-else" });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    expect(prompt(ctx)).toContain("their ask");
    expect(prompt(ctx)).not.toContain("my note to myself");
  });
});

describe("a comment that arrives during a long run", () => {
  const runningTask = (status: string) => ({
    _id: TASK, user_id: "user_1", title: "Shepherd PR #12", prompt: "old", status, schedule_type: "event",
    originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply",
  });

  test("a comment 2 minutes into a 5 minute run wakes the session when the run ends, exactly once", async () => {
    const ctx = context({}, { agent_tasks: [runningTask("running")] });
    ctx._now = 120_000;
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(prompt(ctx)).toBe("old");
    expect(ctx._queue).toHaveLength(1);

    // Time passes. The run ends at 5 minutes; every retry before that finds it going.
    const RUN_ENDS = 300_000;
    let ticks = 0;
    while (ctx._queue.length) {
      ctx._queue.sort((a: any, b: any) => a.due - b.due);
      const next = ctx._queue.shift();
      ctx._now = next.due;
      if (ctx._now >= RUN_ENDS) ctx.db._tables.agent_tasks[0].status = "scheduled";
      else expect(prompt(ctx)).toBe("old");
      await (wake as any)._handler(ctx, next.args);
      ticks++;
    }
    expect(ticks).toBeGreaterThan(1);
    expect(prompt(ctx)).toContain("please add a test for the retry path");
    expect(ctx.db._tables.pull_requests[0].shepherd_wake_count).toBe(1);
    expect(ctx.db._tables.pull_requests[0].shepherd_pending_reasons).toEqual([]);
  });
});
