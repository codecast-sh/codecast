// What happens to a message nobody read when the trigger that holds it is paused, cancelled, killed or left, and the
// rules that keep it whole (lib/prWakeUnread, lib/agentTaskRows followShepherdTrigger). Each test follows a story.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { pickupWait } from "./lib/prWakeRetry";
import { flushHandBacks, recordingScheduler, settleWakes, stepWake, type Scheduled } from "./prWake.testkit";
import { bindShepherd, closeOutShepherd, wakeShepherd } from "./prShepherd";
import { applyCancel, applyPause, applyResume, applyRunNow } from "./agentTasks";
import { applyReactivate, cancelTasksBoundToConversation, reactivateTasksCanceledOnKill } from "./lib/agentTaskRows";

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


/** A trigger a person paused with its message still on it, as older code left them. */
const pausedHolding = (w: ReturnType<typeof world>) => { w.trig(2).status = "paused"; };
const promptOf = (w: ReturnType<typeof world>, id: string) => w.db._tables.agent_tasks.find((t: any) => t._id === id).prompt as string;
/** Who is told by the one message that is armed. */
const told = (w: ReturnType<typeof world>) => {
  expect(w.armed()).toHaveLength(1);
  const prompt = promptOf(w, w.armed()[0]);
  return [1, 2, 3, 4].filter((n) => prompt.includes(`PR #${n}:`));
};

describe("a carrier paused by a person, cancelled or left", () => {
  test("its pull request merging after the pause still gives the followers their reasons back", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    pausedHolding(w);
    Object.assign(w.pr(2), { state: "merged" });
    await closeOutShepherd(w.ctx, w.pr(2), "merged");
    await flushHandBacks(w.ctx, w.scheduled);
    for (const n of [1, 3]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
    await settleWakes(w.ctx, w.scheduled);
    expect(told(w)).toEqual([1, 3]);
  });

  test("turning the paused lead off, and on again, do the same", async () => {
    for (const again of [false, true]) {
      const w = await handedOver();
      pausedHolding(w);
      setSystemTime(T0 + MIN);
      await bindShepherd(w.ctx, w.pr(2), CONV, false);
      await flushHandBacks(w.ctx, w.scheduled);
      if (again) await bindShepherd(w.ctx, w.pr(2), CONV, true);
      await flushHandBacks(w.ctx, w.scheduled);
      for (const n of [1, 3]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
      await settleWakes(w.ctx, w.scheduled);
      expect(told(w).filter((n) => n !== 2)).toEqual([1, 3]);
    }
  });

  test("a cancel from the trigger page or the CLI gives them back, and the cancelled owner is left out", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    await applyCancel(w.ctx, w.trig(2));
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.pr(2).shepherd_enabled).toBe(false);
    for (const n of [1, 3]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
    await settleWakes(w.ctx, w.scheduled);
    expect(told(w)).toEqual([1, 3]);
  });

  test("a pause gives everyone back and lets go of the message, followers' news goes on their own trigger, resuming wakes the owner", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    await applyPause(w.ctx, w.trig(2));
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.trig(2).run_at).toBeUndefined();
    expect(w.armed()).toEqual([]);
    for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
    await settleWakes(w.ctx, w.scheduled);
    // The followers are told, by the one message, without the paused owner: a person paused its trigger.
    expect(told(w)).toEqual([1, 3]);
    expect(w.pr(2).shepherd_pending_reasons.length).toBeGreaterThan(0);
    const carrier = w.armed()[0];
    // Resuming does not deliver the old message about the followers again: it holds nothing, and the owner's chain starts.
    w.scheduled.length = 0;
    await applyResume(w.ctx, w.trig(2));
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.armed()).toEqual([carrier]);
    expect(w.scheduled.some((s) => s.args.pr_id === "pr_2")).toBe(true);
  });

  test("running a paused trigger by hand does not send the message whose reasons were given back", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    expect(promptOf(w, "task_2")).toContain("PR #1:");
    await applyPause(w.ctx, w.trig(2));
    await settleWakes(w.ctx, w.scheduled);
    await applyRunNow(w.ctx, w.trig(2));
    expect(w.trig(2).run_at).toBe(Date.now());
    expect(promptOf(w, "task_2")).toContain("#2");
    for (const n of [1, 3]) expect(promptOf(w, "task_2")).not.toContain(`#${n}`);
  });

  test("a follower that leaves, or is turned off, takes its part out of the message and the rest is built again", async () => {
    for (const how of ["other session", "off", "merged"] as const) {
      const w = await handedOver();
      setSystemTime(T0 + MIN);
      if (how === "other session") await bindShepherd(w.ctx, w.pr(3), "conv_2" as any, true);
      else if (how === "off") await bindShepherd(w.ctx, w.pr(3), CONV, false);
      else { Object.assign(w.pr(3), { state: "merged" }); await closeOutShepherd(w.ctx, w.pr(3), "merged"); }
      await flushHandBacks(w.ctx, w.scheduled);
      // The old message never goes out as it stands, and the lead and the other follower hear again.
      expect(w.armed()).toEqual([]);
      for (const n of [1, 2]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
      await settleWakes(w.ctx, w.scheduled);
      expect(told(w)).toEqual([1, 2]);
    }
  });
});

describe("a kill cancels every trigger of the session and the undo brings them back", () => {
  const kill = (w: ReturnType<typeof world>) => cancelTasksBoundToConversation(w.ctx, "user_1" as any, CONV);
  const undo = (w: ReturnType<typeof world>) => reactivateTasksCanceledOnKill(w.ctx, "user_1" as any, CONV);

  for (const [label, wait] of [["within 30 seconds", 20_000], ["after an hour", 60 * MIN]] as const) {
    test(`undone ${label}: nobody is lost, and the message is not sent twice`, async () => {
      const w = await handedOver();
      setSystemTime(T0 + MIN);
      expect(await kill(w)).toBe(3);
      await flushHandBacks(w.ctx, w.scheduled);
      expect(w.armed()).toEqual([]);
      for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_enabled).toBe(false);
      setSystemTime(T0 + MIN + wait);
      await settleWakes(w.ctx, w.scheduled);
      expect(await undo(w)).toBe(3);
      await flushHandBacks(w.ctx, w.scheduled);
      for (const n of [1, 2, 3]) expect(w.pr(n).shepherd_enabled).toBe(true);
      // The trigger that held it comes back with no run due, so the old text cannot go out; all three are heard again, once.
      expect(w.armed()).toEqual([]);
      await settleWakes(w.ctx, w.scheduled);
      expect(told(w)).toEqual([1, 2, 3]);
      const sent = w.db._tables.agent_tasks.filter((t: any) => String(t._id).startsWith("task_") && (t.prompt as string).startsWith("This message covers"));
      expect(sent).toHaveLength(1);
    });
  }

  // PR 2 leads the message, 1 and 3 ride on it.
  for (const [label, ended, left] of [["a follower", [3], [1, 2]], ["the lead", [2], [1, 3]], ["the lead and then a follower", [2, 3], [1]]] as const) {
    test(`${label} merging while the session is killed costs the others nothing`, async () => {
      const w = await handedOver();
      setSystemTime(T0 + MIN);
      await kill(w);
      await settleWakes(w.ctx, w.scheduled);
      setSystemTime(T0 + 60 * MIN);
      for (const n of ended) {
        Object.assign(w.pr(n), { state: "merged" });
        await closeOutShepherd(w.ctx, w.pr(n), "merged");
        await settleWakes(w.ctx, w.scheduled);
      }
      expect(await undo(w)).toBe(left.length);
      await flushHandBacks(w.ctx, w.scheduled);
      for (const n of left) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
      await settleWakes(w.ctx, w.scheduled);
      expect(w.armed()).toHaveLength(1);
      const prompt = promptOf(w, w.armed()[0]);
      for (const n of left) expect(prompt).toContain(`#${n}`);
      for (const n of ended) expect(prompt).not.toContain(`#${n}`);
    });
  }

  test("a follower's trigger re-armed by hand before the undo leaves the ones still killed what they were not told", async () => {
    const w = await handedOver();
    await kill(w);
    setSystemTime(T0 + 60 * MIN);
    await applyReactivate(w.ctx, w.trig(1));
    await flushHandBacks(w.ctx, w.scheduled);
    expect(w.pr(1).shepherd_pending_reasons.length).toBeGreaterThan(0);
    expect(await undo(w)).toBe(2);
    await flushHandBacks(w.ctx, w.scheduled);
    for (const n of [2, 3]) expect(w.pr(n).shepherd_pending_reasons.length).toBeGreaterThan(0);
    await settleWakes(w.ctx, w.scheduled);
    expect(told(w)).toEqual([1, 2, 3]);
  });

  test("the lead leaving for another session while this one is killed leaves the followers their reasons", async () => {
    const w = await handedOver();
    await kill(w);
    setSystemTime(T0 + 60 * MIN);
    await bindShepherd(w.ctx, w.pr(2), "conv_2" as any, true);
    await settleWakes(w.ctx, w.scheduled);
    expect(await undo(w)).toBe(2);
    await settleWakes(w.ctx, w.scheduled);
    expect(told(w)).toEqual([1, 3]);
  });
});

describe("a review nobody told the session about", () => {
  test("is not dropped because a later one was handed over directly, when the message that held it is taken back", async () => {
    const w = await handedOver();
    w.db._tables.reviews.push(
      { _id: "r1", pull_request_id: "pr_1", github_review_id: 21, state: "commented", body: "rename-the-flag-please", submitted_at: T0 - 5000 },
      { _id: "r2", pull_request_id: "pr_1", github_review_id: 22, state: "commented", body: "second", submitted_at: T0 + 60_000, session_delivered_at: T0 + 61_000 },
    );
    Object.assign(w.pr(1), { shepherd_last_wake_reason: "review_submitted" });
    setSystemTime(T0 + 10 * MIN);
    w.comment(2, "c2");
    await wakeShepherd(w.ctx, "pr_2" as any, "review_comment_created", "samvit on a.ts:1");
    await settleWakes(w.ctx, w.scheduled, 6);
    expect(promptOf(w, "task_2")).toContain("rename-the-flag-please");
    // The review is one of the reasons it was woken for again, beside its failed check that is still red (the headline).
    expect([...w.pr(1).shepherd_last_wake_reasons].sort()).toEqual(["check_failed", "review_submitted"]);
  });

  test("a wake given back carries no stamp of having reached anyone, so the next try judges every review", async () => {
    const w = await handedOver();
    setSystemTime(T0 + MIN);
    await bindShepherd(w.ctx, w.pr(3), CONV, false);
    await flushHandBacks(w.ctx, w.scheduled);
    for (const n of [1, 2]) {
      expect(w.pr(n).shepherd_last_wake_at).toBeUndefined();
      expect(w.pr(n).shepherd_last_wake_reason).toBeUndefined();
      expect(w.pr(n).shepherd_wake_task_id).toBeUndefined();
    }
  });
});

describe("a chain waiting for a machine that never comes back", () => {
  test("the wait grows with the age of the message, from two minutes to a quarter of an hour, and never ends", () => {
    expect(pickupWait(0)).toBe(2 * MIN);
    expect(pickupWait(5 * MIN)).toBe(2 * MIN);
    expect(pickupWait(40 * MIN)).toBe(10 * MIN);
    expect(pickupWait(10 * 60 * MIN)).toBe(15 * MIN);
  });

  test("six pull requests and a machine that is gone: the chain looks less often as the hours pass, and keeps its reasons", async () => {
    setSystemTime(T0);
    const w = world([1, 2, 3, 4, 5, 6].map((number) => ({ number, mergeable: number === 6 ? true : false, checks_state: number === 6 ? "failure" : "success" })));
    for (const n of [1, 2, 3, 4, 5, 6]) await wakeShepherd(w.ctx, `pr_${n}` as any, n === 6 ? "check_failed" : "conflict", "x");
    const seen = new Set<unknown>();
    const delays: number[] = [];
    for (let i = 0; i < 80; i++) {
      if (!(await stepWake(w.ctx, w.scheduled))) break;
      for (const sch of w.scheduled) if (!seen.has(sch)) { seen.add(sch); delays.push(sch.delay); }
    }
    const left = [1, 2, 3, 4, 5, 6].find((n) => !w.pr(n).shepherd_wake_task_id)!;
    expect(w.pr(left).shepherd_pending_reasons.length).toBeGreaterThan(0);
    expect(Date.now() - T0).toBeGreaterThan(2 * 60 * MIN);
    expect(Math.max(...delays)).toBeGreaterThan(2 * MIN);
    expect(Math.max(...delays)).toBeLessThanOrEqual(15 * MIN);
  });
});

describe("from everything to what needs work", () => {
  test("drops the news that waits, and with nothing left the chain's mark goes too; work keeps its chain", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, checks_state: "success", shepherd_wakes: "everything" }, { number: 2, shepherd_wakes: "everything" }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "checks_green");
    await wakeShepherd(w.ctx, "pr_2" as any, "check_failed", "lint");
    await wakeShepherd(w.ctx, "pr_2" as any, "bot_activity", "a bot");
    expect(w.pr(1).shepherd_wake_chain_until).toBeDefined();
    await bindShepherd(w.ctx, w.pr(1), CONV, true, "work");
    expect(w.pr(1).shepherd_pending_reasons).toEqual([]);
    expect(w.pr(1).shepherd_wake_chain_until).toBeUndefined();
    const chain = w.pr(2).shepherd_wake_chain_until;
    await bindShepherd(w.ctx, w.pr(2), CONV, true, "work");
    expect(w.pr(2).shepherd_pending_reasons).toEqual(["check_failed"]);
    expect(w.pr(2).shepherd_wake_chain_until).toBe(chain);
  });
});
