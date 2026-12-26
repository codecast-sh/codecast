// A message nobody picked up yet is one message for the session, rebuilt whole, never overwritten and never joined by
// a second one (lib/prWakeUnread, lib/prWakeBatch). Each test follows a story from the events to the claim.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { PICKUP_GRACE_MS } from "./lib/prWakeRetry";
import { unreadWake } from "./lib/prWakeUnread";
import { patchTask } from "./lib/agentTaskRows";
import { flushHandBacks, recordingScheduler, settleWakes, type Scheduled } from "./prWake.testkit";
import { bindShepherd, closeOutShepherd, wakeShepherd } from "./prShepherd";

const CONV = "conv_1" as any;
const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);
const MIN = 60_000;

afterEach(() => setSystemTime());

const task = (n: number, over: Record<string, any> = {}) => ({
  _id: `task_${n}`, user_id: "user_1", title: `Shepherd PR #${n}`, prompt: `old ${n}`, status: "scheduled", schedule_type: "event",
  originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply",
  event_filter: { event_type: "pr_shepherd", repository: "codecast-sh/codecast", pr_number: n }, ...over,
});
const pull = (n: number, over: Record<string, any> = {}) => ({
  _id: `pr_${n}`, team_id: "team_1", repository: "codecast-sh/codecast", number: n, title: `Change ${n}`, state: "open", head_ref: `b${n}`, base_ref: "main",
  head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [], created_at: n, updated_at: 100 + n,
  shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: `task_${n}`, checks_state: "failure", ...over,
});

function world(prs: Array<Record<string, any>>, seed: Record<string, any[]> = {}) {
  const scheduled: Scheduled[] = [];
  const db = makeFakeDb({
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "Work" }, { _id: "conv_2", user_id: "user_1", is_private: true, title: "Elsewhere" }],
    users: [{ _id: "user_1", github_username: "owner-login" }],
    pull_requests: prs.map((p) => pull(p.number, p)),
    agent_tasks: [...prs.map((p) => task(p.number)), ...armedTriggerRows("pr_review")],
    reviews: [], review_comments: [], tasks: [], external_events: [], github_app_installations: [],
    ...seed,
  });
  const ctx: any = { db, scheduler: recordingScheduler(scheduled) };
  const pr = (n: number) => db._tables.pull_requests.find((r: any) => r.number === n);
  const trig = (n: number) => db._tables.agent_tasks.find((r: any) => r._id === `task_${n}`);
  /** The triggers that hold a message nobody has read. */
  const armed = () => db._tables.agent_tasks.filter((t: any) => String(t._id).startsWith("task_") && t.status === "scheduled" && t.run_at != null).map((t: any) => t._id);
  /** What a daemon does: claims the trigger, and later reports the run done. */
  const claim = (n: number) => Object.assign(trig(n), { status: "running", firing_claimed_at: Date.now(), lease_holder: "daemon" });
  const finish = (n: number) => Object.assign(trig(n), { status: "scheduled", run_at: undefined, last_run_at: Date.now(), lease_holder: undefined });
  const comment = (n: number, id: string) => db._tables.review_comments.push({ _id: id, pull_request_id: `pr_${n}`, content: `say ${id}`, resolved: false, created_at: Date.now(), author_github_username: "samvit", author_association: "MEMBER", file_path: "a.ts", line_number: 1 });
  return { ctx, db, scheduled, pr, trig, armed, claim, finish, comment };
}

/** Three pull requests heard at once: PR 2 leads on its trigger, and the message sits there unread. */
async function handedOver(extra: Array<Record<string, any>> = []) {
  setSystemTime(T0);
  const w = world([{ number: 1 }, { number: 2, checks_state: "success", mergeable: false }, { number: 3, checks_state: "success" }, ...extra]);
  w.comment(3, "c3");
  await wakeShepherd(w.ctx, "pr_3" as any, "review_comment_created", "samvit on a.ts:1");
  await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint failure");
  await wakeShepherd(w.ctx, "pr_2" as any, "conflict", "against main");
  await settleWakes(w.ctx, w.scheduled);
  return w;
}

describe("the machine is asleep and the message sits unread", () => {
  test("a batch, then events on the lead, a follower and a new pull request, are one message when the machine takes it", async () => {
    const w = await handedOver([{ number: 4, checks_state: "success", mergeable: true }]);
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(2).prompt).toStartWith("This message covers 3 pull requests");
    const firstRun = w.trig(2).run_at;
    for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_wake_task_id).toBe("task_2");
    for (const n of [1, 2, 3]) expect(unreadWake(w.pr(n), w.trig(2))).toBe(true);

    // Ten minutes on, the machine still sleeps. Something new on the lead, on a follower, and on a pull request the
    // message never covered: each starts its chain.
    setSystemTime(T0 + 10 * MIN);
    w.comment(2, "c2");
    w.comment(3, "c3b");
    w.comment(4, "c4");
    await wakeShepherd(w.ctx, "pr_2" as any, "review_comment_created", "samvit on a.ts:1");
    await wakeShepherd(w.ctx, "pr_3" as any, "review_comment_created", "samvit on a.ts:1");
    await wakeShepherd(w.ctx, "pr_4" as any, "review_comment_created", "samvit on a.ts:1");
    const answers = await settleWakes(w.ctx, w.scheduled, 6);
    expect(answers.filter((a) => a.woken)).toHaveLength(1);

    // One message holds everything, on the trigger that carried the first, and no other trigger holds one.
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(2).run_at).toBeGreaterThan(firstRun);
    const prompt = w.trig(2).prompt as string;
    expect(prompt).toStartWith("This message covers 4 pull requests");
    for (const n of [1, 2, 3, 4]) expect(prompt).toContain(`PR #${n}`);
    expect(prompt).toContain("Woken because a check failed.");
    expect(prompt).toContain("say c4");
    expect(prompt).toContain("say c3b");
    for (const n of [1, 3, 4]) expect(w.trig(n).prompt).toBe(`old ${n}`);
    for (const n of [1, 2, 3, 4]) {
      expect(w.pr(n).shepherd_wake_task_id).toBe("task_2");
      expect(w.pr(n).shepherd_pending_reasons).toEqual([]);
      expect(w.pr(n).shepherd_wake_chain_until).toBeUndefined();
    }
    // It is the same message: the pull requests it covered are not woken a second time.
    for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_wake_count).toBe(1);
    expect(w.pr(4).shepherd_wake_count).toBe(1);
    expect(w.pr(1).shepherd_noise_wakes ?? []).toEqual([]);

    // The machine wakes and takes it.
    w.claim(2);
    expect(w.armed()).toEqual([]);
    w.finish(2);
    expect(w.armed()).toEqual([]);
    expect(unreadWake(w.pr(1), w.trig(2))).toBe(false);
  });

  test("an event on a pull request that was not in the message does not schedule its own trigger beside the unread one", async () => {
    const w = await handedOver([{ number: 4, checks_state: "success", mergeable: true }]);
    setSystemTime(T0 + 5 * MIN);
    w.comment(4, "c4");
    await wakeShepherd(w.ctx, "pr_4" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled, 4);
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(4).run_at).toBeUndefined();
    expect(w.trig(2).prompt).toContain("PR #4");
  });

  test("an event while the handover is fresh waits for the machine, then the message is taken back and rebuilt whole", async () => {
    const w = await handedOver();
    const handedAt = w.trig(2).run_at;
    setSystemTime(T0 + MIN);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    // Within the grace the message is as good as running: nothing is overwritten.
    setSystemTime(T0 + MIN + 30_000);
    await settleWakes(w.ctx, w.scheduled, 1);
    expect(w.trig(2).run_at).toBe(handedAt);
    expect(w.trig(2).prompt).not.toContain("say c1");
    expect(w.pr(1).shepherd_pending_reasons).toEqual(["review_comment_created"]);
    // Past the grace it goes out again, whole.
    setSystemTime(T0 + 30_000 + PICKUP_GRACE_MS + 10_000);
    await settleWakes(w.ctx, w.scheduled, 10);
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(2).prompt).toStartWith("This message covers 3 pull requests");
    expect(w.trig(2).prompt).toContain("say c1");
    for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_wake_count).toBe(1);
  });

  test("a message claimed and not sent is still unread: news waits for the retry, and once that is overdue it is rebuilt whole", async () => {
    const w = await handedOver();
    setSystemTime(T0 + 2 * MIN);
    w.claim(2);
    for (const n of [1, 2, 3]) expect(unreadWake(w.pr(n), w.trig(2))).toBe(false);
    // The send failed: the run is scheduled again with a run_at and keeps the claim's stamp.
    const retryAt = Date.now() + 10 * MIN;
    Object.assign(w.trig(2), { status: "scheduled", run_at: retryAt, retry_count: 1, lease_holder: undefined });
    for (const n of [1, 2, 3]) expect(unreadWake(w.pr(n), w.trig(2))).toBe(true);
    // A trigger with nothing due has no message to take back.
    expect(unreadWake(w.pr(1), { ...w.trig(2), run_at: undefined })).toBe(false);
    w.comment(3, "c3b");
    await wakeShepherd(w.ctx, "pr_3" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled, 2);
    expect(w.trig(2).run_at).toBe(retryAt);
    // The machine never came back for it.
    await settleWakes(w.ctx, w.scheduled, 20);
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(2).run_at).toBeGreaterThanOrEqual(retryAt + PICKUP_GRACE_MS);
    expect(w.trig(2).prompt).toStartWith("This message covers 3 pull requests");
    expect(w.trig(2).prompt).toContain("say c3b");
    for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_wake_count).toBe(1);
    // A run that finished is the proof that it went.
    w.claim(2);
    w.finish(2);
    for (const n of [1, 2, 3]) expect(unreadWake(w.pr(n), w.trig(2))).toBe(false);
  });

  test("more than five: the ones that do not fit keep their reasons and a live chain, and are not lost to the sleeping machine", async () => {
    setSystemTime(T0);
    const w = world([1, 2, 3, 4, 5, 6].map((number) => ({ number, mergeable: number === 6 ? true : false, checks_state: number === 6 ? "failure" : "success" })));
    for (const n of [1, 2, 3, 4, 5, 6]) await wakeShepherd(w.ctx, `pr_${n}` as any, n === 6 ? "check_failed" : "conflict", "x");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    const covered = [1, 2, 3, 4, 5, 6].filter((n) => w.pr(n).shepherd_wake_task_id);
    expect(covered).toHaveLength(5);
    const left = [1, 2, 3, 4, 5, 6].find((n) => !covered.includes(n))!;
    expect(w.pr(left).shepherd_pending_reasons).not.toEqual([]);
    // Hours pass with nobody home: the one left out still has its reasons and a chain that is going.
    setSystemTime(T0 + 3 * 60 * MIN);
    expect(w.pr(left).shepherd_pending_reasons).not.toEqual([]);
    await settleWakes(w.ctx, w.scheduled, 40);
    expect(w.pr(left).shepherd_pending_reasons).not.toEqual([]);
    expect(w.scheduled.some((s) => s.args.pr_id === `pr_${left}`)).toBe(true);
    expect(w.armed()).toHaveLength(1);
    // The machine takes the five, and the sixth goes out after that run.
    const carrier = w.armed()[0].replace("task_", "");
    w.claim(Number(carrier));
    w.finish(Number(carrier));
    await settleWakes(w.ctx, w.scheduled, 5);
    expect(w.pr(left).shepherd_wake_task_id).toBeDefined();
    expect(w.pr(left).shepherd_pending_reasons).toEqual([]);
  });
});

describe("what the rebuilt message counts", () => {
  test("news only: a message taken back and rebuilt is not a second noise wake", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, checks_state: "success", shepherd_wakes: "everything" }, { number: 2, checks_state: "success", shepherd_wakes: "everything" }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "checks_green");
    await wakeShepherd(w.ctx, "pr_2" as any, "bot_activity", "a bot");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    const stamps = () => [1, 2].flatMap((n) => w.pr(n).shepherd_noise_wakes ?? []);
    expect(stamps()).toHaveLength(1);
    setSystemTime(T0 + 10 * MIN);
    await wakeShepherd(w.ctx, "pr_1" as any, "bot_activity", "another bot");
    await settleWakes(w.ctx, w.scheduled, 6);
    expect(w.armed()).toHaveLength(1);
    expect(stamps()).toHaveLength(1);
    for (const n of [1, 2]) expect(w.pr(n).shepherd_wake_count).toBe(1);
  });

  test("two unread messages left on two triggers become one, and the old one never goes out", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }, { number: 3 }]);
    Object.assign(w.pr(1), { shepherd_wake_task_id: "task_1", shepherd_last_wake_at: T0, shepherd_last_wake_reason: "check_failed" });
    Object.assign(w.pr(2), { shepherd_wake_task_id: "task_2", shepherd_last_wake_at: T0, shepherd_last_wake_reason: "check_failed" });
    Object.assign(w.pr(3), { shepherd_wake_task_id: "task_2", shepherd_last_wake_at: T0, shepherd_last_wake_reason: "check_failed" });
    Object.assign(w.trig(1), { run_at: T0, prompt: "message about 1" });
    Object.assign(w.trig(2), { run_at: T0, prompt: "message about 2 and 3" });
    setSystemTime(T0 + 10 * MIN);
    w.comment(3, "c3");
    await wakeShepherd(w.ctx, "pr_3" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled, 6);
    expect(w.armed()).toHaveLength(1);
    const left = w.db._tables.agent_tasks.filter((t: any) => String(t._id).startsWith("task_") && t.run_at == null);
    expect(left).toHaveLength(2);
    expect(w.db._tables.agent_tasks.find((t: any) => t._id === w.armed()[0]).prompt).toStartWith("This message covers 3 pull requests");
  });
});

describe("the carrier and the lead of a rebuilt message", () => {
  test("can be different: the message leads with another pull request and still goes on the trigger that carried it", async () => {
    const w = await handedOver();
    // The conflict that led it is gone by the time the machine's turn comes round; something else needs work first.
    Object.assign(w.pr(2), { mergeable: true });
    setSystemTime(T0 + 10 * MIN);
    w.comment(1, "c1");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled, 6);
    expect(w.armed()).toEqual(["task_2"]);
    const prompt = w.trig(2).prompt as string;
    expect(prompt).toStartWith("This message covers 2 pull requests");
    expect(prompt).not.toContain("PR #2");
    expect(prompt.indexOf("PR #1")).toBeLessThan(prompt.indexOf("PR #3"));
    expect(w.trig(1).run_at).toBeUndefined();
    for (const n of [1, 3]) expect(w.pr(n).shepherd_wake_task_id).toBe("task_2");
    expect(w.pr(2).shepherd_wake_task_id).toBeUndefined();
  });

  test("a covered pull request pushed out by a more urgent one keeps its reasons and a live chain", async () => {
    setSystemTime(T0);
    const w = world([1, 2, 3, 4, 5, 6].map((number) => ({ number, checks_state: "failure", mergeable: true })));
    for (const n of [1, 2, 3, 4, 5]) await wakeShepherd(w.ctx, `pr_${n}` as any, "check_failed", "x");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    for (const n of [1, 2, 3, 4, 5]) expect(w.pr(n).shepherd_wake_task_id).toBeDefined();
    setSystemTime(T0 + 10 * MIN);
    Object.assign(w.pr(6), { mergeable: false });
    await wakeShepherd(w.ctx, "pr_6" as any, "conflict", "main");
    await settleWakes(w.ctx, w.scheduled, 8);
    expect(w.armed()).toHaveLength(1);
    expect(w.pr(6).shepherd_wake_task_id).toBeDefined();
    const out = [1, 2, 3, 4, 5].filter((n) => w.pr(n).shepherd_wake_task_id == null);
    expect(out).toHaveLength(1);
    expect(w.pr(out[0]).shepherd_pending_reasons).toEqual(["check_failed"]);
    expect(w.pr(out[0]).shepherd_wake_chain_until).toBeGreaterThan(Date.now());
    expect(w.scheduled.some((s) => s.args.pr_id === `pr_${out[0]}`)).toBe(true);
  });
});

describe("the pull request that carries the message ends, pauses or moves before anyone read it", () => {
  const mergeLead = (w: ReturnType<typeof world>) => {
    Object.assign(w.pr(2), { state: "merged" });
    return closeOutShepherd(w.ctx, w.pr(2), "merged").then(() => flushHandBacks(w.ctx, w.scheduled));
  };

  test("the lead merging gives the followers their reasons back on their own triggers", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    await mergeLead(w);
    expect(w.trig(2).status).toBe("completed");
    expect(w.trig(2).run_at).toBeUndefined();
    expect(w.armed()).toEqual([]);
    for (const n of [1, 3]) {
      expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
      expect(w.pr(n).shepherd_wake_chain_until).toBeGreaterThan(Date.now());
      expect(w.pr(n).shepherd_wake_task_id).toBeUndefined();
    }
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    const carrier = w.armed()[0];
    expect(carrier).not.toBe("task_2");
    expect(w.db._tables.agent_tasks.find((t: any) => t._id === carrier).prompt).toStartWith("This message covers 2 pull requests");
    for (const n of [1, 3]) expect(w.pr(n).shepherd_wake_task_id).toBe(carrier);
  });

  test("a pause gives them back the same way, and the paused one is left out", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    await bindShepherd(w.ctx, w.pr(2), CONV, false);
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.trig(2).status).toBe("completed");
    expect(w.armed()).toEqual([]);
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    const prompt = w.db._tables.agent_tasks.find((t: any) => t._id === w.armed()[0]).prompt as string;
    expect(prompt).not.toContain("PR #2");
    expect(prompt).toContain("PR #1");
    expect(prompt).toContain("PR #3");
  });

  test("a move to another session: the old one gets its followers, the new one only its own, and the trigger leaves with no old message", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    await bindShepherd(w.ctx, w.pr(2), "conv_2" as any, true);
    expect(w.trig(2).originating_conversation_id).toBe("conv_2");
    expect(w.trig(2).run_at).toBeUndefined();
    expect(w.trig(2).prompt).not.toContain("This message covers");
    expect(w.pr(2).shepherd_pending_reasons).toEqual([]);
    expect(w.pr(2).shepherd_wake_task_id).toBeUndefined();
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    const carrier = w.db._tables.agent_tasks.find((t: any) => t._id === w.armed()[0]);
    expect(carrier.originating_conversation_id).toBe(CONV);
    expect(carrier.prompt).toStartWith("This message covers 2 pull requests");
    expect(carrier.prompt).not.toContain("PR #2");
    for (const n of [1, 3]) expect(w.pr(n).shepherd_wake_task_id).toBe(carrier._id);
  });

  test("the lead's run failing for the last time gives them back too: nothing was sent", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    w.claim(2);
    // What failTaskRun writes when no retry is left (retriesSpentFields).
    await patchTask(w.ctx, w.trig(2), { status: "failed", retry_count: 3, lease_holder: undefined, last_run_failed: true });
    await flushHandBacks(w.ctx, w.scheduled);
    for (const n of [1, 3]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    const { prompt } = w.trig(Number(w.armed()[0].replace("task_", "")));
    expect(prompt).toStartWith("This message covers 2 pull requests");
    expect(prompt).not.toContain("PR #2");
  });

  test("a run already going on the lead's trigger is left alone", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    w.claim(2);
    await mergeLead(w);
    for (const n of [1, 3]) expect(w.pr(n).shepherd_pending_reasons).toEqual([]);
    expect(w.pr(1).shepherd_wake_task_id).toBe("task_2");
  });
});

describe("a review the session was handed directly", () => {
  test("is dropped when the message is built, even with its wake already in the chain", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, checks_state: "success" }, { number: 2 }]);
    w.db._tables.reviews.push({ _id: "r1", pull_request_id: "pr_1", github_review_id: 11, state: "commented", body: "please rename", submitted_at: T0 - 1000, session_delivered_at: T0 + 5_000, author_github_username: "samvit" });
    await wakeShepherd(w.ctx, "pr_1" as any, "review_submitted", "samvit commented");
    await wakeShepherd(w.ctx, "pr_2" as any, "check_failed", "lint");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(2).prompt).not.toContain("This message covers");
    expect(w.pr(1).shepherd_pending_reasons).toEqual([]);
    expect(w.pr(1).shepherd_wake_chain_until).toBeUndefined();
    expect(w.pr(1).shepherd_wake_count ?? 0).toBe(0);
  });

  test("still goes out when one review it can stand for was not handed over", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, checks_state: "success" }]);
    w.db._tables.reviews.push(
      { _id: "r1", pull_request_id: "pr_1", github_review_id: 11, state: "commented", body: "one", submitted_at: T0 - 2000, session_delivered_at: T0 },
      { _id: "r2", pull_request_id: "pr_1", github_review_id: 12, state: "commented", body: "two", submitted_at: T0 - 1000 },
    );
    await wakeShepherd(w.ctx, "pr_1" as any, "review_submitted", "samvit commented");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_1"]);
  });
});

describe("turning on what is already on", () => {
  test("keeps the reasons, the chain and the carrying trigger, whether or not the choice changes, and the message still goes out once", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "success", mergeable: false }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint");
    const chain = w.pr(1).shepherd_wake_chain_until;
    for (const wakes of [undefined, "everything", "work"] as const) {
      await bindShepherd(w.ctx, w.pr(1), CONV, true, wakes);
      expect(w.pr(1).shepherd_pending_reasons).toEqual(["check_failed"]);
      expect(w.pr(1).shepherd_wake_chain_until).toBe(chain);
    }
    await wakeShepherd(w.ctx, "pr_2" as any, "conflict", "main");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_2"]);
    expect(w.trig(2).prompt).toStartWith("This message covers 2 pull requests");
    for (const wakes of [undefined, "everything"] as const) {
      await bindShepherd(w.ctx, w.pr(1), CONV, true, wakes);
      expect(w.pr(1).shepherd_wake_task_id).toBe("task_2");
    }
  });
});

describe("a page comment that only an unread message listed", () => {
  /** A comment on the pull request's page by a reviewer, or by its author. */
  const say = (w: ReturnType<typeof world>, n: number, id: string, login = "samvit") =>
    w.db._tables.review_comments.push({ _id: id, pull_request_id: `pr_${n}`, content: `say ${id}`, resolved: false, created_at: Date.now(), author_github_username: login, author_association: "MEMBER" });
  const stamp = (w: ReturnType<typeof world>, id: string) => w.db._tables.review_comments.find((c: any) => c._id === id).shepherd_listed_at;
  const promptOf = (w: ReturnType<typeof world>) => w.db._tables.agent_tasks.find((t: any) => t._id === w.armed()[0]).prompt as string;

  /** PR 2 leads and PR 1 rides along with a page comment on it. Then PR 1's author speaks, before any machine took the message. */
  async function listedUnread() {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "success", mergeable: false }]);
    say(w, 1, "ask");
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint failure");
    await wakeShepherd(w.ctx, "pr_2" as any, "conflict", "against main");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_2"]);
    expect(promptOf(w)).toContain("say ask");
    expect(stamp(w, "ask")).toBe(w.pr(1).shepherd_last_wake_at);
    setSystemTime(Date.now() + MIN);
    say(w, 1, "later", "ashot");
    return w;
  }
  /** Listed again, as the first time: the stamp is the new message's, and nothing is left to remember. */
  const listedAgain = (w: ReturnType<typeof world>) => {
    expect(promptOf(w)).toContain("say ask");
    expect(stamp(w, "ask")).toBe(w.pr(1).shepherd_last_wake_at);
    expect(w.pr(1).shepherd_unheard_at).toBeUndefined();
  };

  test("is listed again when the lead merges, though the author has spoken since", async () => {
    const w = await listedUnread();
    const handed = w.pr(1).shepherd_last_wake_at;
    Object.assign(w.pr(2), { state: "merged" });
    await closeOutShepherd(w.ctx, w.pr(2), "merged");
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.pr(1).shepherd_last_wake_at).toBeUndefined();
    expect(w.pr(1).shepherd_unheard_at).toBe(handed);
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_1"]);
    listedAgain(w);
  });

  test("is listed again when the lead is paused", async () => {
    const w = await listedUnread();
    await bindShepherd(w.ctx, w.pr(2), CONV, false);
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toEqual(["task_1"]);
    listedAgain(w);
  });

  test("is listed again when its pull request did not fit the rebuilt message", async () => {
    setSystemTime(T0);
    const w = world([1, 2, 3, 4, 5, 6].map((number) => ({ number, checks_state: "failure", mergeable: true })));
    for (const n of [1, 2, 3, 4, 5]) say(w, n, `ask${n}`);
    for (const n of [1, 2, 3, 4, 5]) await wakeShepherd(w.ctx, `pr_${n}` as any, "check_failed", "x");
    await settleWakes(w.ctx, w.scheduled);
    setSystemTime(T0 + 10 * MIN);
    for (const n of [1, 2, 3, 4, 5]) say(w, n, `later${n}`, "ashot");
    Object.assign(w.pr(6), { mergeable: false });
    await wakeShepherd(w.ctx, "pr_6" as any, "conflict", "main");
    await settleWakes(w.ctx, w.scheduled, 8);
    const out = [1, 2, 3, 4, 5].find((n) => w.pr(n).shepherd_wake_task_id == null)!;
    expect(w.pr(out).shepherd_unheard_at).toBe(stamp(w, `ask${out}`));
    // The five that rode along are listed whole again already.
    for (const n of [1, 2, 3, 4, 5]) if (n !== out) expect(promptOf(w)).toContain(`say ask${n}`);
    // The machine takes that message, and the one left out goes next with its comment.
    const carrier = Number(w.armed()[0].replace("task_", ""));
    w.claim(carrier);
    w.finish(carrier);
    await settleWakes(w.ctx, w.scheduled, 5);
    expect(w.armed()).toHaveLength(1);
    expect(promptOf(w)).toContain(`say ask${out}`);
    expect(w.pr(out).shepherd_unheard_at).toBeUndefined();
  });

  test("is listed at the next wake when the review that led the message was handed over directly", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, checks_state: "success" }]);
    const review = { _id: "r1", pull_request_id: "pr_1", github_review_id: 11, state: "commented", body: "please rename", submitted_at: T0 - 1000, author_github_username: "samvit" } as Record<string, any>;
    w.db._tables.reviews.push(review);
    say(w, 1, "ask");
    await wakeShepherd(w.ctx, "pr_1" as any, "review_submitted", "samvit commented");
    await settleWakes(w.ctx, w.scheduled);
    expect(promptOf(w)).toContain("say ask");
    setSystemTime(T0 + 10 * MIN);
    say(w, 1, "later", "ashot");
    // Codecast hands the review to the session itself, and one more event finds nothing left to say.
    w.db._tables.reviews.find((r: any) => r._id === "r1").session_delivered_at = Date.now();
    await wakeShepherd(w.ctx, "pr_1" as any, "review_submitted", "samvit commented");
    await settleWakes(w.ctx, w.scheduled, 8);
    expect(w.armed()).toEqual([]);
    expect(w.pr(1).shepherd_unheard_at).toBe(stamp(w, "ask"));
    setSystemTime(T0 + 30 * MIN);
    Object.assign(w.pr(1), { checks_state: "failure" });
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint");
    await settleWakes(w.ctx, w.scheduled, 8);
    listedAgain(w);
  });

  test("a message that was read keeps its stamps: the author's later word answers them", async () => {
    const w = await listedUnread();
    w.claim(2);
    w.finish(2);
    await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint failure");
    await settleWakes(w.ctx, w.scheduled);
    expect(w.armed()).toHaveLength(1);
    expect(promptOf(w)).not.toContain("say ask");
  });
});
