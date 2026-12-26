// What only "everything" hears is news, not work: it is limited per session per hour (lib/prWakePlan), and a
// noise reason alone never makes a chain that polls.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { NOISE_PER_HOUR, NOISE_WINDOW_MS } from "./lib/prWakePlan";
import { BATCH_FIRST_WAIT_MS } from "./lib/prWakeRetry";
import { recordingScheduler, stepWake, type Scheduled } from "./prWake.testkit";
import { wakeShepherd } from "./prShepherd";

const CONV = "conv_1" as any;
const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);
const HOUR = 60 * 60 * 1000;

afterEach(() => setSystemTime());

function world(prs: Array<Record<string, any>>) {
  const scheduled: Scheduled[] = [];
  const db = makeFakeDb({
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "Work" }],
    users: [{ _id: "user_1", github_username: "owner-login" }],
    pull_requests: prs.map((p) => ({
      _id: `pr_${p.number}`, team_id: "team_1", repository: "codecast-sh/codecast", number: p.number, title: `Change ${p.number}`, state: "open",
      head_ref: `b${p.number}`, base_ref: "main", head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [], created_at: 1,
      updated_at: 100 + p.number, shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: `task_${p.number}`, checks_state: "success",
      shepherd_wakes: "everything", ...p,
    })),
    agent_tasks: [...prs.map((p) => ({
      _id: `task_${p.number}`, user_id: "user_1", title: "s", prompt: "old", status: "scheduled", schedule_type: "event", originating_conversation_id: CONV,
      retry_count: 0, run_count: 0, created_at: 0, mode: "apply",
    })), ...armedTriggerRows("pr_review")],
    reviews: [], review_comments: [], tasks: [], external_events: [], github_app_installations: [],
  });
  const ctx: any = { db, scheduler: recordingScheduler(scheduled), _scheduled: scheduled };
  const pr = (n: number) => db._tables.pull_requests.find((r: any) => r.number === n);
  const trig = (n: number) => db._tables.agent_tasks.find((r: any) => r._id === `task_${n}`);
  const wakes = () => scheduled.filter((s) => s.args.pr_id);
  /** The session's run ends a moment after a message: its triggers wait again. */
  const runsEnd = () => { for (const t of db._tables.agent_tasks) if (t.run_at != null) Object.assign(t, { status: "scheduled", run_at: undefined }); };
  return { ctx, db, scheduled, pr, trig, wakes, runsEnd };
}

/** One noise event, its chain run to the end, and the session's run over. Returns what the chain said. */
async function oneNoiseWake(w: ReturnType<typeof world>, n = 1) {
  await wakeShepherd(w.ctx, `pr_${n}` as any, "bot_activity", "review-bot[bot] on the pull request");
  const answer = await stepWake(w.ctx, w.scheduled);
  w.runsEnd();
  return answer;
}

describe("the choice decides whether news wakes it", () => {
  test("under 'work' every kind of news is quiet and nothing is stored or scheduled", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1, shepherd_wakes: undefined }]);
    for (const reason of ["checks_green", "approved", "bot_activity", "words_edited"]) {
      expect(await wakeShepherd(w.ctx, "pr_1" as any, reason)).toEqual({ woken: false, reason: "not_actionable" });
    }
    expect(w.wakes()).toHaveLength(0);
    expect(w.pr(1).shepherd_pending_reasons ?? []).toEqual([]);
  });

  test("under 'everything' the checks going green wake it, after the short wait", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    expect((await wakeShepherd(w.ctx, "pr_1" as any, "checks_green")).reason).toBe("queued");
    expect((await stepWake(w.ctx, w.scheduled))?.woken).toBe(true);
    expect(w.trig(1).prompt).toContain("Woken because the checks went green");
    expect(w.pr(1).shepherd_last_wake_reason).toBe("checks_green");
  });

  test("green checks that went red while it waited are dropped when the message is made", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "checks_green");
    w.pr(1).checks_state = "failure";
    expect((await stepWake(w.ctx, w.scheduled))?.woken).toBe(false);
    expect(w.trig(1).prompt).toBe("old");
  });

  test("behind, a clean merge, a push and a review request stay quiet under both", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    for (const reason of ["behind", "ready", "synchronize", "review_requested", "opened", "bound"]) {
      expect((await wakeShepherd(w.ctx, "pr_1" as any, reason)).reason).toBe("not_actionable");
    }
  });

  test("a noise reason left behind when the choice goes back to 'work' is dropped, not delivered", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    await wakeShepherd(w.ctx, "pr_1" as any, "bot_activity");
    w.pr(1).shepherd_wakes = "work";
    expect((await stepWake(w.ctx, w.scheduled))?.reason).toBe("not_actionable");
    expect(w.trig(1).prompt).toBe("old");
    expect(w.pr(1).shepherd_wake_chain_until).toBeUndefined();
  });
});

describe("at most six noise wakes an hour per session", () => {
  test("the seventh waits, with one scheduled call at the moment the hour allows it, and goes out then", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }]);
    const firstStamp = T0 + BATCH_FIRST_WAIT_MS;
    for (let i = 0; i < NOISE_PER_HOUR; i++) {
      setSystemTime(T0 + i * 60_000);
      expect((await oneNoiseWake(w))?.woken).toBe(true);
    }
    expect(w.pr(1).shepherd_noise_wakes).toHaveLength(NOISE_PER_HOUR);
    setSystemTime(T0 + 10 * 60_000);
    const held = await oneNoiseWake(w);
    expect(held).toEqual({ woken: false, reason: "limited" });
    expect(w.pr(1).shepherd_wake_count).toBe(NOISE_PER_HOUR);
    expect(w.pr(1).shepherd_pending_reasons).toEqual(["bot_activity"]);
    // Exactly one call, due when the oldest of the six leaves the hour.
    expect(w.wakes()).toHaveLength(1);
    expect(w.wakes()[0].due).toBeGreaterThanOrEqual(firstStamp + NOISE_WINDOW_MS);
    expect(w.wakes()[0].due).toBeLessThan(firstStamp + NOISE_WINDOW_MS + 5000);
    // More news meanwhile joins it and schedules nothing.
    setSystemTime(T0 + 20 * 60_000);
    expect((await wakeShepherd(w.ctx, "pr_1" as any, "checks_green")).reason).toBe("joined");
    expect(w.wakes()).toHaveLength(1);
    // When the hour allows, it goes out, both reasons in one message.
    expect((await stepWake(w.ctx, w.scheduled))?.woken).toBe(true);
    expect(w.pr(1).shepherd_wake_count).toBe(NOISE_PER_HOUR + 1);
    expect(w.trig(1).prompt).toContain("the checks went green");
    expect(w.wakes()).toHaveLength(0);
  });

  test("the limit is the session's, over all its pull requests", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }]);
    for (let i = 0; i < NOISE_PER_HOUR; i++) {
      setSystemTime(T0 + i * 60_000);
      expect((await oneNoiseWake(w, (i % 2) + 1))?.woken).toBe(true);
    }
    setSystemTime(T0 + 10 * 60_000);
    expect((await oneNoiseWake(w, 2))?.reason).toBe("limited");
    expect((await oneNoiseWake(w, 1))?.reason).toBe("limited");
  });

  test("something that needs work is never held back, does not count, and carries the held news with it", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2, checks_state: "failure" }]);
    for (let i = 0; i < NOISE_PER_HOUR; i++) {
      setSystemTime(T0 + i * 60_000);
      await oneNoiseWake(w, 1);
    }
    setSystemTime(T0 + 10 * 60_000);
    expect((await oneNoiseWake(w, 1))?.reason).toBe("limited");
    await wakeShepherd(w.ctx, "pr_2" as any, "check_failed", "lint");
    const next = w.wakes().find((s) => s.args.pr_id === "pr_2")!;
    expect(next.delay).toBe(BATCH_FIRST_WAIT_MS);
    // PR 2's chain fires first, because its call is the soonest.
    w.scheduled.sort((a, b) => a.due - b.due);
    expect((await stepWake(w.ctx, w.scheduled))?.woken).toBe(true);
    expect(w.trig(2).prompt).toContain("This message covers 2 pull requests");
    expect(w.trig(2).prompt).toContain("a bot reviewed or commented");
    expect(w.pr(1).shepherd_pending_reasons).toEqual([]);
    // Neither stamp nor count: the hour still holds six.
    expect(w.pr(2).shepherd_noise_wakes ?? []).toEqual([]);
    expect(w.pr(1).shepherd_noise_wakes).toHaveLength(NOISE_PER_HOUR);
  });

  test("a bot that answers every push of the session for two hours: never more than six messages in any hour, nothing lost, nothing that polls", async () => {
    setSystemTime(T0);
    const w = world([{ number: 1 }, { number: 2 }]);
    const handedAt: number[] = [];
    let calls = 0;
    let maxQueued = 0;
    const total = () => w.db._tables.pull_requests.reduce((n: number, p: any) => n + (p.shepherd_wake_count ?? 0), 0);
    // Every call due by now, in order, each at its own time.
    const sweep = async () => {
      for (let next = w.wakes().sort((x, y) => x.due - y.due)[0]; next && next.due <= Date.now(); next = w.wakes().sort((x, y) => x.due - y.due)[0]) {
        const before = total();
        await stepWake(w.ctx, w.scheduled);
        calls++;
        if (total() > before) { handedAt.push(Date.now()); w.runsEnd(); }
      }
    };
    // A push every two minutes for two hours; the bot answers each, on one pull request or the other.
    for (let minute = 0; minute <= 120; minute += 2) {
      setSystemTime(T0 + minute * 60_000);
      await sweep();
      await wakeShepherd(w.ctx, `pr_${(minute / 2) % 2 + 1}` as any, "bot_activity", "bot on the pull request");
      maxQueued = Math.max(maxQueued, w.wakes().length);
    }
    // The bot is quiet from here: let the hours pass until nothing waits.
    for (let minute = 122; minute <= 122 + 180 && w.wakes().length; minute += 1) {
      setSystemTime(T0 + minute * 60_000);
      await sweep();
    }
    // Never more than six messages in any hour.
    for (const at of handedAt) expect(handedAt.filter((x) => x >= at && x < at + HOUR).length).toBeLessThanOrEqual(NOISE_PER_HOUR);
    expect(handedAt.length).toBeGreaterThan(NOISE_PER_HOUR);
    // Nothing is lost: what waited went out, and nothing is left waiting.
    for (const n of [1, 2]) expect(w.pr(n).shepherd_pending_reasons ?? []).toEqual([]);
    expect(w.wakes()).toHaveLength(0);
    // Nothing loops: a chain per pull request at most, and a handful of calls each time the limit came up.
    expect(maxQueued).toBeLessThanOrEqual(2);
    expect(calls).toBeLessThan(40);
  });
});
