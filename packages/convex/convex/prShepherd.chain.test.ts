// The retry chain of a shepherd wake has its own mark on the pull request
// (shepherd_wake_chain_until), so a leftover reasons list, a lost scheduled
// call or an older chain's end can never pass for, or undo, a live chain.
import { afterEach, describe, expect, test, setSystemTime } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { processCommentWebhooks } from "./githubWebhooks";
import { bindShepherd, closeOutShepherd, wake, wakeShepherd } from "./prShepherd";
import { MAX_WAKE_RETRIES, totalWakeWaitMs } from "./lib/prWakeRetry";

const CONV = "conv_1" as any;
const PR = "pr_1" as any;
const TASK = "agent_tasks_seed" as any;
const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);

afterEach(() => setSystemTime());

function context(pr: Record<string, any> = {}, taskStatus = "running", webhook?: Record<string, any>) {
  const events = webhook
    ? [{ _id: "event_1", delivery_id: "d1", event_type: "issue_comment", action: "created", processed: false, created_at: 0,
        payload: JSON.stringify({
          action: "created", repository: { full_name: "codecast-sh/codecast" }, issue: { number: 12, pull_request: {} },
          comment: { id: 4242, body: "please add a test", html_url: "u", created_at: "2026-09-03T10:00:00Z", updated_at: "2026-09-03T10:00:00Z",
            user: { login: "samvit" }, author_association: "MEMBER", ...webhook },
        }) }]
    : [];
  const db = makeFakeDb({
    github_webhook_events: events,
    pull_requests: [{
      _id: PR, team_id: "team_1", repository: "codecast-sh/codecast", number: 12, title: "t", state: "open", head_ref: "x", base_ref: "main",
      head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [], created_at: 1, updated_at: 2,
      shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: TASK, ...pr,
    }],
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "g" }],
    users: [{ _id: "user_1", github_username: "owner-login" }],
    agent_tasks: [
      { _id: TASK, user_id: "user_1", title: "s", prompt: "old", status: taskStatus, schedule_type: "event", originating_conversation_id: CONV,
        retry_count: 0, run_count: 0, created_at: 0, mode: "apply" },
      ...armedTriggerRows("pr_review"),
    ],
    github_app_installations: [], external_events: [], reviews: [], review_comments: [], tasks: [],
  });
  const queue: Array<{ due: number; args: any }> = [];
  const ctx: any = { db, _queue: queue };
  ctx.scheduler = { async runAfter(delay: number, _ref: any, args: any) { queue.push({ due: Date.now() + delay, args }); }, async runAt() {} };
  return ctx;
}

const row = (ctx: any) => ctx.db._tables.pull_requests[0];
const task = (ctx: any) => ctx.db._tables.agent_tasks[0];
/** Run the next scheduled call, at its own time. */
async function step(ctx: any) {
  ctx._queue.sort((a: any, b: any) => a.due - b.due);
  const next = ctx._queue.shift();
  setSystemTime(next.due);
  return (await (wake as any)._handler(ctx, next.args)) as { woken: boolean; reason?: string };
}

describe("the chain's own mark", () => {
  test("a list left behind by the old code is not a chain: the next comment starts one, and it arrives when the run ends", async () => {
    setSystemTime(T0);
    const ctx = context({ shepherd_pending_reasons: ["review_comment_created"] }, "running", {});
    await (processCommentWebhooks as any)._handler(ctx, { limit: 5 });
    expect(ctx._queue).toHaveLength(1);
    expect(ctx._queue[0].args.chain).toBe(row(ctx).shepherd_wake_chain_until);
    expect(row(ctx).shepherd_wake_chain_until).toBeGreaterThan(T0 + totalWakeWaitMs());
    task(ctx).status = "scheduled";
    expect((await step(ctx)).woken).toBe(true);
    expect(task(ctx).prompt).toContain("please add a test");
    expect(row(ctx).shepherd_wake_chain_until).toBeUndefined();
  });

  test("a chain that waits on news alone is replaced when something needs work: the old call stops, and the new chain hands both over", async () => {
    setSystemTime(T0);
    const ctx = context({ shepherd_wakes: "everything", checks_state: "success" }, "scheduled");
    // News starts chain X.
    await wakeShepherd(ctx, PR, "checks_green");
    const x = row(ctx).shepherd_wake_chain_until;
    // A comment that needs work starts chain Y; X's call is not the live one any more.
    expect((await wakeShepherd(ctx, PR, "issue_comment_created", "B")).reason).toBe("queued");
    const y = row(ctx).shepherd_wake_chain_until;
    expect(y).not.toBe(x);
    const [retryOfX] = ctx._queue.filter((q: any) => q.args.chain === x);
    const writes = ctx.db._patched.length;
    expect(((await (wake as any)._handler(ctx, retryOfX.args)) as any).reason).toBe("delivered");
    expect(ctx.db._patched.length).toBe(writes);
    expect(row(ctx).shepherd_pending_reasons).toEqual(["checks_green", "issue_comment_created"]);
    expect(row(ctx).shepherd_wake_chain_until).toBe(y);
    ctx._queue.splice(ctx._queue.indexOf(retryOfX), 1);
    expect((await step(ctx)).woken).toBe(true);
    expect(task(ctx).prompt).toContain("someone commented on the pull request");
    expect(row(ctx).shepherd_pending_reasons).toEqual([]);
  });

  test("a dropped scheduled call leaves a mark that runs out: the next comment starts a chain instead of joining nothing", async () => {
    setSystemTime(T0);
    const ctx = context({ checks_state: "failure", mergeable: false });
    expect((await wakeShepherd(ctx, PR, "check_failed")).reason).toBe("queued");
    ctx._queue.length = 0; // the call was lost
    setSystemTime(T0 + 60_000);
    expect((await wakeShepherd(ctx, PR, "conflict")).reason).toBe("joined");
    setSystemTime(row(ctx).shepherd_wake_chain_until + 1);
    expect((await wakeShepherd(ctx, PR, "review_comment_created")).reason).toBe("queued");
    expect(ctx._queue).toHaveLength(1);
    expect(ctx._queue[0].args.chain).toBe(row(ctx).shepherd_wake_chain_until);
    expect(row(ctx).shepherd_wake_chain_until).toBeGreaterThan(Date.now());
  });

  test("a retry scheduled before the mark existed counts as a new wake", async () => {
    setSystemTime(T0);
    const ctx = context({ shepherd_pending_reasons: ["check_failed"], checks_state: "failure" });
    expect((await wakeShepherd(ctx, PR, "check_failed", undefined, 7)).reason).toBe("queued");
    expect(ctx._queue[0].args).toMatchObject({ attempt: 1, chain: row(ctx).shepherd_wake_chain_until });
    // Run over: it hands the reasons over like any wake.
    const done = context({ shepherd_pending_reasons: ["check_failed"], checks_state: "failure" }, "scheduled");
    expect((await wakeShepherd(done, PR, "check_failed", undefined, 7)).reason).toBe("queued");
    expect((await step(done)).woken).toBe(true);
  });

  test("never more than one live chain, and two chains begun in the same millisecond have different numbers", async () => {
    setSystemTime(T0);
    const ctx = context({ checks_state: "failure", mergeable: false });
    await wakeShepherd(ctx, PR, "check_failed");
    await wakeShepherd(ctx, PR, "conflict");
    await wakeShepherd(ctx, PR, "review_comment_created");
    expect(ctx._queue).toHaveLength(1);
    const first = row(ctx).shepherd_wake_chain_until;
    // Handed over, then the same millisecond begins another chain.
    task(ctx).status = "scheduled";
    expect((await step(ctx)).woken).toBe(true);
    setSystemTime(T0 + 30_000);
    task(ctx).status = "running";
    await wakeShepherd(ctx, PR, "check_failed");
    expect(row(ctx).shepherd_wake_chain_until).not.toBe(first);
    const wakes = () => ctx._queue.filter((q: any) => q.args.pr_id);
    expect(wakes()).toHaveLength(1);
    // The first chain's retry finds a number that is not its own.
    const before = ctx.db._patched.length;
    expect((await wakeShepherd(ctx, PR, "check_failed", undefined, 1, first)).reason).toBe("delivered");
    expect(ctx.db._patched.length).toBe(before);
    expect(wakes()).toHaveLength(1);
  });

  test("giving up, turning off and rebinding clear the mark where they clear the reasons", async () => {
    setSystemTime(T0);
    const ctx = context({ checks_state: "failure" });
    await wakeShepherd(ctx, PR, "check_failed");
    const chain = row(ctx).shepherd_wake_chain_until;
    expect((await wakeShepherd(ctx, PR, "check_failed", undefined, MAX_WAKE_RETRIES, chain)).reason).toBe("still_running");
    expect(row(ctx).shepherd_wake_chain_until).toBeUndefined();
    expect(row(ctx).shepherd_pending_reasons).toEqual([]);

    const off = context({ shepherd_enabled: false, shepherd_wake_chain_until: T0 + 1000 });
    await wakeShepherd(off, PR, "check_failed");
    expect(row(off).shepherd_wake_chain_until).toBeUndefined();
  });

  test("a retry that finds the trigger paused lets the chain go, so the next wake can start one", async () => {
    setSystemTime(T0);
    const ctx = context();
    await wakeShepherd(ctx, PR, "check_failed");
    expect(row(ctx).shepherd_wake_chain_until).toBeGreaterThan(T0);
    task(ctx).status = "paused";
    expect(await step(ctx)).toMatchObject({ woken: false, reason: "no_task" });
    expect(row(ctx).shepherd_wake_chain_until).toBeUndefined();
    task(ctx).status = "running";
    await wakeShepherd(ctx, PR, "check_failed");
    expect(ctx._queue).toHaveLength(1);
  });

  test("turning it on again keeps the mark, and turning it off and on, a new session and closing out clear it", async () => {
    setSystemTime(T0);
    const again = context({ shepherd_wake_chain_until: T0 + 60_000, shepherd_pending_reasons: ["check_failed"] });
    await bindShepherd(again, row(again), CONV, true);
    expect(row(again).shepherd_wake_chain_until).toBe(T0 + 60_000);
    expect(row(again).shepherd_pending_reasons).toEqual(["check_failed"]);
    const paused = context({ shepherd_wake_chain_until: T0 + 60_000, shepherd_pending_reasons: ["check_failed"] });
    await bindShepherd(paused, row(paused), CONV, false);
    expect(row(paused).shepherd_wake_chain_until).toBeUndefined();
    const moved = context({ shepherd_wake_chain_until: T0 + 60_000, shepherd_pending_reasons: ["check_failed"] });
    await bindShepherd(moved, row(moved), "conv_2" as any, true);
    expect(row(moved).shepherd_wake_chain_until).toBeUndefined();
    const rebound = context({ shepherd_enabled: false, shepherd_wake_chain_until: T0 + 60_000, shepherd_pending_reasons: ["check_failed"] });
    await bindShepherd(rebound, row(rebound), CONV, true);
    expect(row(rebound).shepherd_wake_chain_until).toBeUndefined();
    const closed = context({ shepherd_wake_chain_until: T0 + 60_000, shepherd_pending_reasons: ["check_failed"] });
    await closeOutShepherd(closed, row(closed), "merged");
    expect(row(closed).shepherd_wake_chain_until).toBeUndefined();
  });
});
