// Events close together are one message, and a session that shepherds several pull
// requests hears them all in one (lib/prWakeBatch, lib/prWakePlan).
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { buildBatchPrompt, buildWakePrompt } from "./lib/prWakePrompt";
import { MAX_WAKE_RETRIES, PICKUP_GRACE_MS, wakeRetryDelay } from "./lib/prWakeRetry";
import { mayWakeShepherd } from "./lib/prWakeAuthor";
import { recordingScheduler, settleWakes, stepWake, type Scheduled } from "./prWake.testkit";
import { bindShepherd, closeOutShepherd, retire, wake, wakeShepherd } from "./prShepherd";

const CONV = "conv_1" as any;
const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);

afterEach(() => setSystemTime());

const task = (n: number, over: Record<string, any> = {}) => ({
  _id: `task_${n}`, user_id: "user_1", title: `Shepherd PR #${n}`, prompt: `old ${n}`, status: "scheduled", schedule_type: "event",
  originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply", ...over,
});

const pull = (n: number, over: Record<string, any> = {}) => ({
  _id: `pr_${n}`, team_id: "team_1", repository: "codecast-sh/codecast", number: n, title: `Change ${n}`, state: "open", head_ref: `b${n}`, base_ref: "main",
  head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [], created_at: 1, updated_at: 100 + n,
  shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: `task_${n}`, checks_state: "failure", ...over,
});

/** A session with the given pull requests, each on its own trigger. */
function world(prs: Array<Record<string, any>>, tasks: Record<number, Record<string, any>> = {}, seed: Record<string, any[]> = {}) {
  const scheduled: Scheduled[] = [];
  const db = makeFakeDb({
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "Work" }],
    users: [{ _id: "user_1", github_username: "owner-login" }],
    pull_requests: prs.map((p) => pull(p.number, p)),
    agent_tasks: [...prs.map((p) => task(p.number, tasks[p.number])), ...armedTriggerRows("pr_review")],
    reviews: [], review_comments: [], tasks: [], external_events: [], github_app_installations: [],
    ...seed,
  });
  const ctx: any = { db, scheduler: recordingScheduler(scheduled), _scheduled: scheduled };
  const pr = (n: number) => db._tables.pull_requests.find((r: any) => r.number === n);
  const trig = (n: number) => db._tables.agent_tasks.find((r: any) => r._id === `task_${n}`);
  return { ctx, db, scheduled, pr, trig };
}

describe("one message for events close together", () => {
  test("a review with six comments and a failed check is one message, handed over once the short wait is over", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    const comments = Array.from({ length: 6 }, (_, i) => ({ _id: `c${i}`, pull_request_id: "pr_1", content: `ask ${i}`, resolved: false, created_at: 10 + i, author_github_username: "samvit", author_association: "MEMBER", file_path: "a.ts", line_number: i + 1 }));
    w.db._tables.review_comments.push(...comments);
    const answers = [] as string[];
    for (let i = 0; i < 6; i++) answers.push((await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", `samvit on a.ts:${i + 1}`)).reason!);
    answers.push((await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "test failure")).reason!);
    expect(answers).toEqual(["queued", "joined", "joined", "joined", "joined", "joined", "joined"]);
    expect(w.scheduled.filter((s) => s.args.pr_id)).toHaveLength(1);
    expect(w.trig(1).prompt).toBe("old 1");
    setSystemTime(T0 + 30_000);
    expect((await settleWakes(w.ctx, w.scheduled)).map((a) => a.woken)).toEqual([true]);
    expect(w.pr(1).shepherd_wake_count).toBe(1);
    expect(w.trig(1).prompt).toContain("ask 5");
    expect(w.trig(1).prompt).toContain("a check failed");
  });

  test("a wake does not hand over before the first wait is over", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    expect(w.scheduled.find((s) => s.args.pr_id)!.delay).toBe(30_000);
    expect(w.pr(1).shepherd_wake_count ?? 0).toBe(0);
  });
});

describe("one message for the pull requests of one session", () => {
  test("the most severe leads on its trigger, the others follow in the same prompt, and every one is handed over", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, checks: [{ name: "lint", status: "completed", conclusion: "failure" }] }, { number: 2, checks_state: "success", mergeable: false }, { number: 3, checks_state: "success" }]);
    w.db._tables.review_comments.push({ _id: "c3", pull_request_id: "pr_3", content: "please rename the flag", resolved: false, created_at: 5, author_github_username: "samvit", author_association: "MEMBER", file_path: "x.ts", line_number: 2 });
    // The comment arrives first, so its chain fires first.
    await wakeShepherd(w.ctx, "pr_3" as any, "review_comment_created", "samvit on x.ts:2");
    setSystemTime(T0 + 1000);
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint failure");
    await wakeShepherd(w.ctx, "pr_2" as any, "conflict", "against main");
    const answers = await settleWakes(w.ctx, w.scheduled);
    expect(answers.map((a) => a.reason ?? (a.woken ? "woken" : "?"))).toEqual(["woken", "delivered", "delivered"]);
    // PR 2's conflict outranks a failed check and a comment.
    expect(w.trig(2).prompt).toStartWith("This message covers 3 pull requests");
    expect(w.trig(2).run_at).toBeGreaterThan(0);
    const prompt = w.trig(2).prompt as string;
    expect(prompt.indexOf("PR #2")).toBeLessThan(prompt.indexOf("PR #1"));
    expect(prompt).toContain("PR #3");
    expect(prompt).toContain("please rename the flag");
    expect(prompt).toContain("- lint: failure");
    expect(prompt.match(/## Your job/g)).toHaveLength(1);
    // The others' triggers do not run.
    expect(w.trig(1).prompt).toBe("old 1");
    expect(w.trig(1).run_at).toBeUndefined();
    expect(w.trig(3).run_at).toBeUndefined();
    for (const n of [1, 2, 3]) {
      expect(w.pr(n).shepherd_wake_count).toBe(1);
      expect(w.pr(n).shepherd_pending_reasons).toEqual([]);
      expect(w.pr(n).shepherd_wake_chain_until).toBeUndefined();
      expect(w.pr(n).shepherd_wake_task_id).toBe("task_2");
    }
    expect(w.pr(2).shepherd_last_wake_reason).toBe("conflict");
    expect(w.pr(1).shepherd_last_wake_reason).toBe("check_failed");
  });

  test("a run of ANY pull request of the session makes the message wait, with the growing waits, and it goes out when the run ends", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }], { 2: { status: "running" } });
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    const first = await stepWake(w.ctx, w.scheduled);
    expect(first).toEqual({ woken: false, reason: "retry_scheduled" });
    expect(w.scheduled.find((s) => s.args.pr_id)!.delay).toBe(wakeRetryDelay(1));
    expect(w.trig(1).prompt).toBe("old 1");
    w.trig(2).status = "scheduled";
    expect((await stepWake(w.ctx, w.scheduled))?.woken).toBe(true);
    expect(w.trig(1).prompt).toContain("a check failed");
  });

  test("a trigger handed a message a moment ago and not picked up yet counts as a run going, then stops counting", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }], { 2: { status: "scheduled", run_at: T0 - 1000 } });
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    expect((await stepWake(w.ctx, w.scheduled))?.reason).toBe("retry_scheduled");
    setSystemTime(T0 + PICKUP_GRACE_MS + 60_000);
    const later = await stepWake(w.ctx, w.scheduled);
    expect(later?.woken ?? later).toBe(true);
  });

  test("at most five pull requests go in one message, and the rest keep their reasons and their chain", async () => {
    setSystemTime(T0);
    const w = world([1, 2, 3, 4, 5, 6, 7].map((number) => ({ number })));
    for (const n of [1, 2, 3, 4, 5, 6, 7]) await wakeShepherd(w.ctx, `pr_${n}` as any, "check_failed", `job ${n}`);
    // PR 7's chain is the one that fires first here; the older ones rank ahead of it on equal reasons.
    w.scheduled.sort((a, b) => b.args.pr_id.localeCompare(a.args.pr_id));
    const answer = await stepWake(w.ctx, w.scheduled);
    expect(answer?.woken).toBe(true);
    const handed = [1, 2, 3, 4, 5, 6, 7].filter((n) => w.pr(n).shepherd_wake_count === 1);
    expect(handed).toEqual([1, 2, 3, 4, 5]);
    for (const n of [6, 7]) expect(w.pr(n).shepherd_pending_reasons).toEqual(["check_failed"]);
    expect(w.pr(7).shepherd_wake_chain_until).toBeGreaterThan(Date.now());
    // The one that fired but did not fit goes on waiting on its own chain.
    expect(w.scheduled.some((s) => s.args.pr_id === "pr_7")).toBe(true);
    expect((w.trig(1).prompt as string).match(/Shepherding codecast-sh\/codecast PR #/g)).toHaveLength(5);
    // Once the run is over the rest go out in the next message.
    w.trig(1).status = "scheduled";
    w.trig(1).run_at = undefined;
    setSystemTime(T0 + PICKUP_GRACE_MS + 120_000);
    await settleWakes(w.ctx, w.scheduled);
    expect([6, 7].map((n) => w.pr(n).shepherd_wake_count)).toEqual([1, 1]);
  });

  test("a message that would read too many rows keeps the rest for the next one", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }]);
    w.db._tables.review_comments.push(...Array.from({ length: 3100 }, (_, i) => ({ _id: `big${i}`, pull_request_id: "pr_1", content: "x", resolved: true, created_at: i, author_github_username: "s" })));
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    await wakeShepherd(w.ctx, "pr_2" as any, "check_failed");
    await stepWake(w.ctx, w.scheduled);
    expect(w.pr(1).shepherd_wake_count).toBe(1);
    expect(w.pr(2).shepherd_wake_count ?? 0).toBe(0);
    expect(w.pr(2).shepherd_pending_reasons).toEqual(["check_failed"]);
  });

  test("a pull request turned off, closed or moved to another session while it waits is not in the message, and keeps nothing", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }]);
    for (const n of [1, 2, 3, 4]) await wakeShepherd(w.ctx, `pr_${n}` as any, "check_failed");
    await bindShepherd(w.ctx, w.pr(2), CONV, false);
    await closeOutShepherd(w.ctx, w.pr(3), "merged");
    w.db._tables.conversations.push({ _id: "conv_2", user_id: "user_1", is_private: true, title: "Other" });
    await bindShepherd(w.ctx, w.pr(4), "conv_2" as any, true);
    await settleWakes(w.ctx, w.scheduled);
    const prompt = w.trig(1).prompt as string;
    expect(prompt).toContain("PR #1");
    for (const n of [2, 3, 4]) expect(prompt).not.toContain(`PR #${n}:`);
    expect(prompt).not.toContain("This message covers");
    expect(w.pr(2).shepherd_pending_reasons).toEqual([]);
    expect(w.pr(3).shepherd_pending_reasons).toEqual([]);
    expect(w.pr(2).shepherd_wake_count ?? 0).toBe(0);
  });

  test("a session with a paused pull request and a live one: the paused one never joins, and its own events wake nobody", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, shepherd_enabled: false }]);
    expect(await wakeShepherd(w.ctx, "pr_2" as any, "check_failed")).toEqual({ woken: false, reason: "disabled" });
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.trig(1).prompt).not.toContain("PR #2");
    expect(w.pr(2).shepherd_wake_count ?? 0).toBe(0);
  });

  test("a review codecast handed to the session itself does not wake it a second time, also when it would sit in a batch", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }]);
    w.db._tables.reviews.push({ _id: "rev_1", pull_request_id: "pr_2", github_review_id: 77, state: "changes_requested", submitted_at: 1, session_delivered_at: 5 });
    w.pr(2).review_decision = "changes_requested";
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    expect(await (wake as any)._handler(w.ctx, { pr_id: "pr_2", reason: "changes_requested", unless_delivered_review: 77 })).toEqual({ woken: false, reason: "delivered_directly" });
    await settleWakes(w.ctx, w.scheduled);
    expect(w.pr(2).shepherd_pending_reasons ?? []).toEqual([]);
    expect(w.trig(1).prompt).not.toContain("PR #2");
  });

  test("a pull request that was already handed over is not handed over again", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    await wakeShepherd(w.ctx, "pr_2" as any, "check_failed");
    await settleWakes(w.ctx, w.scheduled);
    expect([1, 2].map((n) => w.pr(n).shepherd_wake_count)).toEqual([1, 1]);
  });
});

describe("the run belongs to the lead's trigger", () => {
  test("a comment written inside the lead's run is the session's own for a pull request that followed it, when the owner has no linked account", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "success", mergeable: false }], {}, { users: [{ _id: "user_1" }] });
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
    await wakeShepherd(w.ctx, "pr_2" as any, "conflict");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.pr(1).shepherd_wake_task_id).toBe("task_2");
    // The lead's run goes on. PR 1's own trigger never ran.
    w.trig(2).status = "running";
    const at = Date.now() + 5000;
    const person = { login: "samvit", type: "User" };
    expect(await mayWakeShepherd(w.ctx, w.pr(1), person, "MEMBER", at)).toBe(false);
    expect(await mayWakeShepherd(w.ctx, w.pr(2), person, "MEMBER", at)).toBe(false);
    // The run ended long ago: a later comment is a person's.
    w.trig(2).status = "scheduled";
    w.trig(2).last_run_at = Date.now() + 1000;
    expect(await mayWakeShepherd(w.ctx, w.pr(1), person, "MEMBER", Date.now() + 60_000)).toBe(true);
  });

  test("turning it on again keeps which trigger carried the last wake; off, off and on, and a new session forget it", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, shepherd_wake_task_id: "task_9" }]);
    await bindShepherd(w.ctx, w.pr(1), CONV, true);
    expect(w.pr(1).shepherd_wake_task_id).toBe("task_9");
    await bindShepherd(w.ctx, w.pr(1), CONV, false);
    expect(w.pr(1).shepherd_wake_task_id).toBeUndefined();
    w.pr(1).shepherd_wake_task_id = "task_9";
    await bindShepherd(w.ctx, w.pr(1), CONV, true);
    expect(w.pr(1).shepherd_wake_task_id).toBeUndefined();
    w.pr(1).shepherd_wake_task_id = "task_9";
    await bindShepherd(w.ctx, w.pr(1), "conv_2" as any, true);
    expect(w.pr(1).shepherd_wake_task_id).toBeUndefined();
  });
});

describe("the prompt", () => {
  test("a message for one pull request is what the single prompt always was", () => {
    const input: any = { pr: pull(12, { title: "Make it" }), reason: "check_failed", detail: "lint failure", other_reasons: ["conflict"], comments: [], reviews: [] };
    const single = buildWakePrompt(input);
    expect(single).toContain("# Shepherding codecast-sh/codecast PR #12: Make it");
    expect(single).toContain("You own this pull request until it merges.");
    expect(single).not.toContain("This message covers");
    expect(single.match(/## Your job/g)).toHaveLength(1);
  });

  test("a message for several says so once, gives each its own heading and link, and keeps one job", () => {
    const a: any = { pr: pull(1), reason: "conflict" };
    const b: any = { pr: pull(2), reason: "check_failed", detail: "lint", comments: [{ author: "samvit", content: "rename it", url: "https://x/1" }] };
    const prompt = buildBatchPrompt([a, b]);
    expect(prompt).toStartWith("This message covers 2 pull requests you shepherd.");
    expect(prompt).toContain("https://github.com/codecast-sh/codecast/pull/1");
    expect(prompt).toContain("https://github.com/codecast-sh/codecast/pull/2");
    expect(prompt).toContain("rename it");
    expect(prompt).toContain("You own these pull requests until they merge.");
    expect(prompt.match(/## Your job/g)).toHaveLength(1);
    expect(prompt.indexOf("PR #1")).toBeLessThan(prompt.indexOf("PR #2"));
  });
});

test("the waits stay bounded: a chain that never finds the session free gives up", async () => {
  setSystemTime(T0);
  const w = world([{ number: 1 }], { 1: { status: "running" } });
  await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
  const answers = await settleWakes(w.ctx, w.scheduled, 200);
  expect(answers.length).toBeLessThanOrEqual(MAX_WAKE_RETRIES);
  expect(answers[answers.length - 1].reason).toBe("still_running");
  expect(w.pr(1).shepherd_wake_chain_until).toBeUndefined();
});

test("a pull request that merged waits to retire its trigger while the lead's run that carried its last wake is still going", async () => {
  setSystemTime(T0);
  const w = world([{ number: 1 }, { number: 2 }]);
  await wakeShepherd(w.ctx, "pr_1" as any, "check_failed");
  await wakeShepherd(w.ctx, "pr_2" as any, "check_failed");
  await settleWakes(w.ctx, w.scheduled);
  expect(w.pr(2).shepherd_wake_task_id).toBe("task_1");
  Object.assign(w.pr(2), { state: "merged", shepherd_enabled: false });
  w.trig(1).status = "running";
  w.scheduled.length = 0;
  expect(await (retire as any)._handler(w.ctx, { pr_id: "pr_2" })).toEqual({ retired: false });
  expect(w.scheduled.filter((s) => s.args.pr_id === "pr_2" && s.args.attempt === 1)).toHaveLength(1);
  expect(w.trig(2).status).not.toBe("completed");
  w.trig(1).status = "scheduled";
  expect(await (retire as any)._handler(w.ctx, { pr_id: "pr_2", attempt: 1 })).toEqual({ retired: true });
});
