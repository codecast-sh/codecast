// An ordinary comment on the pull request page (issue_comment) wakes the
// shepherd under the same rule as a line comment or a review.
import { describe, expect, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { processCommentWebhooks } from "./githubWebhooks";
import { wake, wakeShepherd } from "./prShepherd";
import { recordMirror } from "./codeComments";
import { PICKUP_GRACE_MS } from "./lib/prWakeRetry";
import { createUserFromGithub } from "./teams";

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
    users: [{ _id: "user_1", github_username: "owner-login" }],
    ...seed,
  });
  // A scheduler that remembers what was asked, with the virtual time it is due.
  const queue: Array<{ due: number; ref: any; args: any }> = [];
  const ctx: any = { db, _queue: queue, _now: 0 };
  ctx.scheduler = { async runAfter(delay: number, ref: any, args: any) { queue.push({ due: ctx._now + delay, ref, args }); }, async runAt() {} };
  return ctx;
}

const run = (ctx: any) => (processCommentWebhooks as any)._handler(ctx, { limit: 5 });
// An event stores its reason and waits a moment: let the wakes that were scheduled run, as they would at their time.
const drain = async (ctx: any) => {
  for (let i = ctx._queue.findIndex((q: any) => q.args.pr_id); i >= 0; i = ctx._queue.findIndex((q: any) => q.args.pr_id)) {
    const [job] = ctx._queue.splice(i, 1);
    await (wake as any)._handler(ctx, job.args);
  }
};
const runAndDrain = async (ctx: any) => { const out = await run(ctx); await drain(ctx); return out; };
// The session's run ended: its trigger is waiting again.
const runEnded = (ctx: any) => { Object.assign(ctx.db._tables.agent_tasks[0], { status: "scheduled", run_at: undefined, last_run_at: Date.now() }); };
const prompt = (ctx: any) => ctx.db._tables.agent_tasks[0].prompt as string;

describe("issue_comment.created", () => {
  test("a person with a role wakes the session, and the prompt carries the fenced text with its author", async () => {
    const ctx = context();
    const out = await runAndDrain(ctx);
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

  test("a teammate whose organization membership is private (NONE, CONTRIBUTOR) wakes it, a stranger with the same words does not", async () => {
    const team = { users: [{ _id: "user_1", github_username: "owner-login" }, { _id: "user_2", github_username: "samvit", github_id: "22" }],
      team_memberships: [{ _id: "m1", user_id: "user_2", team_id: "team_1" }] };
    for (const association of ["NONE", "CONTRIBUTOR"]) {
      const ctx = context({ author_association: association }, team);
      await runAndDrain(ctx);
      expect(prompt(ctx)).toContain("please add a test for the retry path");
    }
    const stranger = context({ author_association: "NONE", user: { login: "someone-else" } }, team);
    await runAndDrain(stranger);
    expect(prompt(stranger)).toBe("old");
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
    await runAndDrain(ctx);
    expect(ctx.db._tables.review_comments[0]).toMatchObject({
      html_url: "https://github.com/c/4242", author_avatar_url: "https://a/s", author_github_username: "samvit", codecast_origin: false,
    });
    expect(ctx.db._tables.review_comments[0].author_kind).toBeUndefined();
    expect(prompt(ctx)).toContain("https://github.com/c/4242");
  });

  test("the echo of a comment a teammate wrote in codecast, back before its GitHub id is recorded, is adopted: no second row, no wake", async () => {
    const mine = { _id: "rc_mine", pull_request_id: PR, codecast_origin: true, content: "please add a test for the retry path", resolved: false, created_at: Date.now() - 2000, _creationTime: Date.now() - 2000, author_user_id: "user_9" };
    const ctx = context({ user: { login: "samvit", avatar_url: "https://a/s" } }, { review_comments: [mine], users: [{ _id: "user_1", github_username: "owner-login" }, { _id: "user_9", github_username: "SamVit" }] });
    const out = await run(ctx);
    expect(out.results[0].status).toBe("no-op");
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(ctx.db._tables.review_comments[0]).toMatchObject({ _id: "rc_mine", github_comment_id: 4242, html_url: "https://github.com/c/4242", author_avatar_url: "https://a/s" });
    expect(prompt(ctx)).toBe("old");

    // The mirror's own stamp arriving afterwards writes the same id and link again.
    await (recordMirror as any)._handler(ctx, { comment_id: "rc_mine", github_comment_id: 4242, html_url: "https://github.com/c/4242", pr_id: PR });
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(ctx.db._tables.review_comments[0]).toMatchObject({ github_comment_id: 4242, html_url: "https://github.com/c/4242", author_user_id: "user_9" });
  });

  test("a reviewer's identical words, while a teammate's codecast row waits for its id, are their own comment and wake the session", async () => {
    const mine = { _id: "rc_t", pull_request_id: PR, codecast_origin: true, content: "please add a test for the retry path", resolved: false, created_at: Date.now() - 60_000, _creationTime: Date.now() - 60_000, author_user_id: "user_9" };
    const users = [{ _id: "user_1", github_username: "owner-login" }, { _id: "user_9", github_username: "teammate" }];
    const ctx = context({}, { review_comments: [mine], users });
    await runAndDrain(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(2);
    expect(ctx.db._tables.review_comments[0].github_comment_id).toBeUndefined();
    expect(prompt(ctx)).toContain("Woken because someone commented");
  });

  test("a row with a file but no line is mirrored as a page comment, and its echo is adopted, not stored twice", async () => {
    const mine = { _id: "rc_f", pull_request_id: PR, codecast_origin: true, file_path: "a.ts", content: "please add a test for the retry path", resolved: false, created_at: Date.now() - 2000, _creationTime: Date.now() - 2000, author_user_id: "user_9" };
    const users = [{ _id: "user_1", github_username: "owner-login" }, { _id: "user_9", github_username: "samvit" }];
    const ctx = context({}, { review_comments: [mine], users });
    await run(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(ctx.db._tables.review_comments[0]).toMatchObject({ _id: "rc_f", github_comment_id: 4242 });
    expect(prompt(ctx)).toBe("old");
  });

  test("the same words on GitHub long after a mirror failed are a new comment and wake the session", async () => {
    const stale = { _id: "rc_old", pull_request_id: PR, codecast_origin: true, content: "please add a test for the retry path", resolved: false, created_at: Date.now() - 3_600_000, _creationTime: Date.now() - 3_600_000 };
    const ctx = context({}, { review_comments: [stale] });
    await runAndDrain(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(2);
    expect(prompt(ctx)).toContain("Woken because someone commented");
  });

  test("the same words from a person on GitHub still wake once the codecast row has its id", async () => {
    const ctx = context({}, {
      review_comments: [{ _id: "rc_mine", pull_request_id: PR, codecast_origin: true, github_comment_id: 1, content: "please add a test for the retry path", resolved: false, created_at: 1 }],
    });
    await runAndDrain(ctx);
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

  test("an edit that comes before the comment wakes the session once, and one that comes after its deletion wakes nobody", async () => {
    const event = (n: number, action: string, body: string, at: string) => ({ _id: `e${n}`, delivery_id: `e${n}`, event_type: "issue_comment", action, processed: false, created_at: n, payload: JSON.stringify({
      action, repository: { full_name: "codecast-sh/codecast" }, issue: { number: 12, pull_request: {} },
      comment: { id: 4242, body, html_url: "https://github.com/c/4242", created_at: "2026-09-03T10:00:00Z", updated_at: at, user: { login: "samvit" }, author_association: "MEMBER" } }) });
    const edited = event(1, "edited", "the edited ask", "2026-09-03T10:05:00Z");
    const ctx = context({}, { github_webhook_events: [edited, event(2, "created", "the first ask", "2026-09-03T10:00:00Z")] });
    await runAndDrain(ctx);
    expect(ctx.db._tables.review_comments).toHaveLength(1);
    expect(ctx.db._tables.review_comments[0].github_edited_at).toBe(Date.parse("2026-09-03T10:05:00Z"));
    expect(prompt(ctx)).toContain("the edited ask");
    expect(prompt(ctx)).not.toContain("the first ask");
    expect(ctx.db._tables.pull_requests[0].shepherd_wake_count).toBe(1);

    const gone = context({}, { github_deleted_comments: [], github_webhook_events: [event(1, "deleted", "the first ask", "2026-09-03T10:00:00Z"), { ...edited, _id: "e3" }] });
    await runAndDrain(gone);
    expect(gone.db._tables.review_comments).toHaveLength(0);
    expect(prompt(gone)).toBe("old");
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
  const FAR = Date.now() + 3_600_000;
  const stamp = (ctx: any, id: string) => ctx.db._tables.review_comments.find((r: any) => r._id === id).shepherd_listed_at;

  test("a wake stamps the page comments it lists, once, and nothing else", async () => {
    const ctx = context({}, {
      review_comments: [
        rc({ _id: "A", github_comment_id: 1, content: "ask A", created_at: 500 }),
        rc({ _id: "L", github_comment_id: 2, content: "line ask", created_at: 600, file_path: "a.ts", line_number: 1 }),
        rc({ _id: "P", github_comment_id: 3, content: "ask P", created_at: 700, shepherd_listed_at: 5 }),
      ],
    });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(stamp(ctx, "A")).toBeGreaterThan(5);
    expect(stamp(ctx, "L")).toBeUndefined();
    expect(stamp(ctx, "P")).toBe(5);
  });

  test("a comment the cut left out is not stamped, so it is not taken for read", async () => {
    const rows = Array.from({ length: 27 }, (_, i) => rc({ _id: `c${i}`, github_comment_id: 100 + i, content: `ask ${i}`, created_at: 1000 + i }));
    const ctx = context({}, { review_comments: rows });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(stamp(ctx, "c0")).toBeUndefined();
    expect(stamp(ctx, "c1")).toBeUndefined();
    expect(stamp(ctx, "c2")).toBeGreaterThan(0);
    expect(prompt(ctx)).toContain("2 older comments are not shown. Read the rest on the pull request: https://github.com/codecast-sh/codecast/pull/12");
  });

  test("a comment stored while the session ran is listed first by the retried wake, and stays listed until the session speaks after that wake", async () => {
    // C is stored; the session posts something unrelated (dated before any wake lists C); the retried wake lists C.
    const rows = [
      rc({ _id: "C", github_comment_id: 1, content: "ask C", created_at: 100 }),
      rc({ _id: "unrelated", github_comment_id: 2, content: "unrelated note", created_at: 200, author_github_username: "Ashot", author_association: "OWNER" }),
    ];
    const ctx = context({}, { review_comments: rows });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).toContain("ask C");
    expect(prompt(ctx)).not.toContain("unrelated note");

    // The next wake still lists it: nobody spoke after the wake that first did.
    runEnded(ctx);
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).toContain("ask C");

    // The session answers after that wake: now it is read.
    ctx.db._tables.review_comments.push(rc({ _id: "answer", github_comment_id: 3, content: "done with C", created_at: FAR, author_github_username: "ashot", author_association: "OWNER" }));
    runEnded(ctx);
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).not.toContain("ask C");
  });

  test("a GitHub edit clears the stamp, so a changed ask is shown again after the session answered", async () => {
    const ctx = context({ id: 4242, body: "ask A, now with a second point" }, {
      review_comments: [
        rc({ _id: "A", github_comment_id: 4242, content: "ask A", created_at: 500, shepherd_listed_at: 1000 }),
        rc({ _id: "answer", github_comment_id: 9, content: "done", created_at: 2000, author_github_username: "ashot", author_association: "OWNER" }),
      ],
    });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).not.toContain("ask A");

    ctx.db._tables.github_webhook_events[0].action = "edited";
    ctx.db._tables.github_webhook_events[0].processed = false;
    await run(ctx);
    expect(stamp(ctx, "A")).toBeUndefined();
    runEnded(ctx);
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).toContain("ask A, now with a second point");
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
    await drain(ctx);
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

describe("an owner with no linked GitHub account", () => {
  const unlinked = { users: [{ _id: "user_1" }, { _id: "user_2", github_username: "teammate", github_id: "22" }], team_memberships: [{ _id: "m1", user_id: "user_2", team_id: "team_1" }],
    authAccounts: [{ _id: "auth_2", userId: "user_2", provider: "github", providerAccountId: "22" }], teams: [{ _id: "team_1", name: "Acme" }] };
  const comment = (n: number, login: string, id: number) => ({
    _id: `e${n}`, delivery_id: `e${n}`, event_type: "issue_comment", action: "created", processed: false, created_at: n,
    payload: JSON.stringify({ action: "created", repository: { full_name: "codecast-sh/codecast" }, issue: { number: 12, pull_request: {} },
      comment: { id: 5000 + n, body: `words ${n}`, html_url: `https://github.com/c/${n}`, created_at: new Date(Date.now() + n * 300_000).toISOString(), updated_at: new Date(Date.now() + n * 300_000).toISOString(), user: { login, id }, author_association: "COLLABORATOR" } }),
  });

  test.each(["without", "after"])("the session's own replies never wake it again, %s a GitHub org import: one wake in ten rounds, each reply minutes after its run ended", async (when) => {
    const ctx = context({}, { ...unlinked, github_webhook_events: [comment(0, "teammate", 22)] }, { author_github_username: "someone-else" });
    // The import finds nobody with the owner's GitHub account, since they never linked it, and makes a second member for it.
    if (when === "after") {
      const made = await (createUserFromGithub as any)._handler(ctx, { github_id: "7", github_username: "owner-on-github", github_avatar_url: "https://github.com/7.png", team_id: "team_1", role: "member" });
      expect(ctx.db._tables.team_memberships.some((m: any) => m.user_id === made.user_id)).toBe(true);
    }
    await runAndDrain(ctx);
    expect(ctx.db._tables.pull_requests[0].shepherd_wake_count).toBe(1);
    for (let round = 1; round <= 10; round++) {
      // The daemon marks the run complete as soon as the message is queued.
      Object.assign(ctx.db._tables.agent_tasks[0], { status: "scheduled", run_at: undefined, last_run_at: Date.now() });
      ctx.db._tables.github_webhook_events.push(comment(round, "owner-on-github", 7));
      await runAndDrain(ctx);
    }
    expect(ctx.db._tables.review_comments).toHaveLength(11);
    expect(ctx.db._tables.pull_requests[0].shepherd_wake_count).toBe(1);
  });

  test("a stranger's words with a role are stored, wake nobody and are listed at the next wake", async () => {
    const ctx = context({}, unlinked);
    await runAndDrain(ctx);
    expect(prompt(ctx)).toBe("old");
    expect(ctx.db._tables.pull_requests[0].shepherd_pending_reasons ?? []).toEqual([]);
    ctx.db._tables.github_webhook_events.push(comment(1, "teammate", 22));
    await runAndDrain(ctx);
    expect(prompt(ctx)).toContain("please add a test for the retry path");
    expect(prompt(ctx)).toContain("words 1");
  });
});

describe("a wake nobody has picked up yet", () => {
  const rc = (id: string, content: string, created_at: number, login = "samvit") => ({ _id: id, github_comment_id: created_at, content, created_at, pull_request_id: PR, resolved: false, author_association: "MEMBER", author_github_username: login, codecast_origin: false });
  const rows = (ctx: any) => ctx.db._tables.review_comments;
  const stamp = (ctx: any, id: string) => rows(ctx).find((r: any) => r._id === id).shepherd_listed_at;
  const own = (id: string) => rc(id, "thanks, will look", Date.now() + 1000, "ashot");
  // No machine took the message and its grace is over: the next one takes it back (lib/prWakeUnread).
  const sleepOn = (ctx: any) => { ctx.db._tables.agent_tasks[0].run_at = Date.now() - PICKUP_GRACE_MS; };
  const tick = () => new Promise((done) => setTimeout(done, 3));

  test("is replaced by one that still lists what it listed, though the author spoke in between, over three wakes", async () => {
    const ctx = context({}, { review_comments: [rc("C", "ask C", 100)] });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    for (const id of ["D", "E", "F"]) {
      await tick();
      sleepOn(ctx);
      rows(ctx).push(own(`own-${id}`), rc(id, `ask ${id}`, 200));
      await wakeShepherd(ctx, PR, "issue_comment_created");
      await drain(ctx);
      expect(prompt(ctx)).toContain("ask C");
      expect(prompt(ctx)).toContain(`ask ${id}`);
    }
    // A machine takes the run and finishes it; the author answers after that.
    Object.assign(ctx.db._tables.agent_tasks[0], { run_at: undefined, last_run_at: Date.now() });
    rows(ctx).push(own("answer"));
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).not.toContain("ask C");
  });

  test("a comment the new message has no room for loses the stamp of the unread one", async () => {
    const ctx = context({}, { review_comments: [rc("C", "ask C", 100)] });
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(stamp(ctx, "C")).toBeGreaterThan(0);
    sleepOn(ctx);
    for (let i = 0; i < 25; i++) rows(ctx).push(rc(`n${i}`, `newer ${i}`, 200 + i));
    await wakeShepherd(ctx, PR, "issue_comment_created");
    await drain(ctx);
    expect(prompt(ctx)).not.toContain("ask C");
    expect(stamp(ctx, "C")).toBeUndefined();
    expect(stamp(ctx, "n0")).toBeGreaterThan(0);
  });
});

test("the owner's own words are known by account id after they renamed it", async () => {
  const ctx = context({ user: { login: "new-name", id: 7 } }, { users: [{ _id: "user_1", github_username: "old-name", github_id: "7" }] }, { author_github_username: "someone-else" });
  await runAndDrain(ctx);
  await wakeShepherd(ctx, PR, "ci_failed");
  await drain(ctx);
  expect(prompt(ctx)).not.toBe("old");
  expect(prompt(ctx)).not.toContain("please add a test for the retry path");
});
