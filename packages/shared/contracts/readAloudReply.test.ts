import { describe, expect, test } from "bun:test";
import { speakableText } from "./readAloud";
import { ACTIVE_AGENT_STATUSES } from "./agentStatus";
import {
  CLOCK_SKEW_MS,
  OTHER_WINDOW_RECHECK_MS,
  REPLY_FRESH_MS,
  REPLY_QUIET_MS,
  REPLY_SETTLE_MS,
  createReplyWatcher,
  mayReadReply,
  replyTurnOf,
  type ReplyFacts,
  type ReplyTiming,
  type ReplyVerdict,
} from "./readAloudReply";

/** Nothing in the way: the agent is done, this window is shown, no microphone, no other window, no read going. */
const CLEAR: ReplyFacts = { status: "idle", live: false, hasPending: false, toolCallOpen: false, awaitingInput: false, blockingDecisions: 0, visible: true, microphone: false, otherWindow: false, playing: false };
/** A reply that has held still, was seen and written a moment ago, after the conversation was opened. */
const FRESH: ReplyTiming = { stillFor: 5_000, seenAgo: 5_000, ownAgo: 6_000, beforeOpen: -5_000, sawWork: false };

const READ: ReplyVerdict = { say: "read" };
const SKIP: ReplyVerdict = { say: "skip" };
const wait = (again: number | null): ReplyVerdict => ({ say: "wait", again });

// The table: every state the rule is asked about, and what it says.
const TABLE: Array<[name: string, facts: Partial<ReplyFacts>, timing: Partial<ReplyTiming>, expected: ReplyVerdict]> = [
  ["everything clear: read", {}, {}, READ],

  // The turn
  ["the agent is working: never, however long the reply has held still", { status: "working", live: true }, { stillFor: 600_000 }, wait(null)],
  ["thinking", { status: "thinking", live: true }, {}, wait(null)],
  ["compacting", { status: "compacting", live: true }, {}, wait(null)],
  ["starting", { status: "starting", live: true }, {}, wait(null)],
  ["working on a row the app no longer holds live is still an open turn", { status: "working", live: false }, {}, wait(null)],
  ["a message waits for the agent", { hasPending: true }, {}, wait(null)],
  ["a tool call has not come back, on a row with no status: the line above it is narration", { status: undefined, live: true, toolCallOpen: true }, { stillFor: 600_000 }, wait(null)],
  ["a permission waits on the person", { status: "permission_blocked", live: true }, {}, wait(null)],
  ["a question the agent asked is open", { awaitingInput: true }, {}, wait(null)],
  ["a decision that blocks the agent is open", { blockingDecisions: 1 }, {}, wait(null)],
  ["a decision that blocks nothing does not silence the reply", { blockingDecisions: 0 }, {}, READ],
  ["idle in its grace: the reply holds still for longer, so not yet", { status: "idle", live: true }, { stillFor: 2_000 }, wait(REPLY_QUIET_MS - 2_000)],
  ["idle in its grace, held still for the quiet time: read", { status: "idle", live: true }, { stillFor: REPLY_QUIET_MS }, READ],
  ["a statusless row in its grace holds still for longer too", { status: undefined, live: true }, { stillFor: 2_000 }, wait(REPLY_QUIET_MS - 2_000)],
  ["settled: the reply waits for its own settle time", {}, { stillFor: 0 }, wait(REPLY_SETTLE_MS)],
  ["settled, held still for the settle time: read", {}, { stillFor: REPLY_SETTLE_MS }, READ],

  // Newness
  ["written three hours ago: not new", {}, { ownAgo: 3 * 3_600_000 }, SKIP],
  ["written just inside the fresh time: read", {}, { ownAgo: REPLY_FRESH_MS }, READ],
  ["written just past it: not new", {}, { ownAgo: REPLY_FRESH_MS + 1 }, SKIP],
  ["first seen too long ago: not new", {}, { seenAgo: REPLY_FRESH_MS + 1 }, SKIP],
  ["written a second before the conversation was opened: history", {}, { beforeOpen: 1_000 }, SKIP],
  ["stamped a minute before it was opened by an agent seen at work since: its clock runs behind, read", {}, { beforeOpen: 60_000, sawWork: true }, READ],
  ["stamped further back than a clock runs behind: history", {}, { beforeOpen: CLOCK_SKEW_MS + 1, sawWork: true }, SKIP],
  ["stamped ahead of this clock: new", {}, { ownAgo: -60_000 }, READ],
  ["not new beats a hidden window: it is passed over now", { visible: false }, { ownAgo: 3 * 3_600_000 }, SKIP],

  // This window
  ["finished while the window was hidden: passed over", { visible: false }, {}, SKIP],
  ["an open microphone waits for it to close", { microphone: true }, {}, wait(null)],
  ["another window's pressed read plays: wait and look again, never drop", { otherWindow: true }, {}, wait(OTHER_WINDOW_RECHECK_MS)],
  ["a read is going here: never cut it, wait for the voice to be free", { playing: true }, {}, wait(null)],
  ["a read going here and a stale reply: the stale one is passed over, not queued", { playing: true }, { ownAgo: REPLY_FRESH_MS + 1 }, SKIP],
  ["a hidden window and an open microphone: passed over", { visible: false, microphone: true, otherWindow: true }, {}, SKIP],
  ["an open turn beats everything else", { status: "working", visible: false, microphone: true, otherWindow: true }, { ownAgo: 3 * 3_600_000 }, wait(null)],
  ["a reply still settling is not passed over yet, old or not", {}, { stillFor: 0, ownAgo: 3 * 3_600_000 }, wait(REPLY_SETTLE_MS)],
];

describe("mayReadReply: the table", () => {
  for (const [name, facts, timing, expected] of TABLE) {
    test(name, () => {
      expect(mayReadReply({ ...CLEAR, ...facts }, { ...FRESH, ...timing })).toEqual(expected);
    });
  }

  test("every status the app calls active is an open turn", () => {
    for (const status of ACTIVE_AGENT_STATUSES) {
      expect(replyTurnOf({ ...CLEAR, status, live: true })).toBe("open");
      expect(replyTurnOf({ ...CLEAR, status, live: false })).toBe("open");
    }
  });

  test("a status that is not active is the idle grace while the row is live, and over after", () => {
    for (const status of ["idle", "stopped", "hibernated", undefined]) {
      expect(replyTurnOf({ ...CLEAR, status, live: true })).toBe("live");
      expect(replyTurnOf({ ...CLEAR, status, live: false })).toBe("over");
    }
  });

  test("the settle time is the caller's to set", () => {
    expect(mayReadReply(CLEAR, { ...FRESH, stillFor: 900 }, 1_000)).toEqual(wait(100));
    expect(mayReadReply(CLEAR, { ...FRESH, stillFor: 1_000 }, 1_000)).toEqual(READ);
  });
});

describe("createReplyWatcher", () => {
  const T0 = 1_000_000;
  const speakable = (c: string | null | undefined) => speakableText(c).length > 0;
  /** A message written `at` ms after the watcher's clock started. */
  const msg = (id: string, at: number, content = "A reply.", role = "assistant") => ({ id, role, timestamp: T0 + at, content });
  const facts = (o: Partial<ReplyFacts> = {}): ReplyFacts => ({ ...CLEAR, ...o });

  function watch() {
    let t = T0;
    const w = createReplyWatcher({ now: () => t, settleMs: 1000, speakable });
    const look = (messages: ReturnType<typeof msg>[], f: Partial<ReplyFacts> = {}, conversationId = "c") => w.observe({ conversationId, ready: true, messages, facts: facts(f) });
    return { w, look, advance: (ms: number) => (t += ms) };
  }

  test("history is never read when a conversation opens", () => {
    const { look, advance } = watch();
    const history = [msg("a", -9_000), msg("b", -8_000)];
    expect(look(history)).toEqual({ read: [], recheckIn: null });
    advance(5000);
    expect(look(history).read).toEqual([]);
  });

  test("nothing happens until the messages have loaded", () => {
    const { w, look, advance } = watch();
    w.observe({ conversationId: "c", ready: false, messages: [], facts: facts() });
    advance(5000);
    w.observe({ conversationId: "c", ready: false, messages: [msg("a", 1)], facts: facts() });
    // The first loaded state is the baseline, whatever it holds.
    expect(look([msg("a", 1)]).read).toEqual([]);
  });

  test("a new reply is read once it has held still, and only once", () => {
    const { look, advance } = watch();
    const base = [msg("a", -9_000)];
    look(base);
    advance(100);
    const withNew = [...base, msg("b", 100, "Done.")];
    expect(look(withNew)).toEqual({ read: [], recheckIn: 1000 });
    advance(400);
    expect(look(withNew)).toEqual({ read: [], recheckIn: 600 });
    advance(700);
    expect(look(withNew).read).toEqual(["b"]);
    advance(5000);
    expect(look(withNew).read).toEqual([]);
  });

  test("a reply still growing waits for it to stop", () => {
    const { look, advance } = watch();
    look([]);
    look([msg("b", 0, "Part")]);
    advance(900);
    expect(look([msg("b", 0, "Part one and two")]).read).toEqual([]);
    advance(900);
    expect(look([msg("b", 0, "Part one and two")]).read).toEqual([]);
    advance(200);
    expect(look([msg("b", 0, "Part one and two")]).read).toEqual(["b"]);
  });

  test("history that hydrates after the first look is not read, newest row or not", () => {
    const { look, advance } = watch();
    look([]);
    const hydrated = [msg("a", -86_400_000), msg("b", -80_000_000), msg("c2", 50, "The last reply of the day before.")];
    look(hydrated);
    advance(2000);
    expect(look(hydrated).read).toEqual([]);
    // What comes after it, alone, is new.
    const next = [...hydrated, msg("d", 2_000, "Fresh.")];
    look(next);
    advance(2000);
    expect(look(next).read).toEqual(["d"]);
  });

  test("a reply a clock behind the agent's machine stamped a minute early is still new", () => {
    const { look, advance } = watch();
    look([], { status: "working", live: true });
    advance(REPLY_QUIET_MS);
    const stamped = [msg("a", -60_000, "Stamped a minute behind.")];
    look(stamped);
    advance(2000);
    expect(look(stamped).read).toEqual(["a"]);
  });

  test("a reply the tail syncs when the conversation opens, written hours ago, is not read", () => {
    const { look, advance } = watch();
    // The cache holds yesterday's answer. The tail then syncs one from three hours ago.
    look([msg("y", -86_400_000, "Yesterday's answer.")]);
    const synced = [msg("y", -86_400_000, "Yesterday's answer."), msg("h", -3 * 3_600_000, "Three hours old.")];
    look(synced);
    advance(5000);
    expect(look(synced).read).toEqual([]);
    advance(60_000);
    expect(look(synced).read).toEqual([]);
  });

  test("a reply finished a minute before the conversation was opened, and synced after, is not read", () => {
    const { look, advance } = watch();
    // Opened from a notification: the cache has no such reply yet, and its row may still say the agent works.
    for (const first of [{}, { status: "working", live: true }]) {
      look([msg("y", -86_400_000)], first, JSON.stringify(first));
      advance(REPLY_QUIET_MS - 1000);
      const synced = [msg("y", -86_400_000), msg("r", -60_000, "Done a minute ago.")];
      look(synced, {}, JSON.stringify(first));
      advance(5000);
      expect(look(synced, {}, JSON.stringify(first)).read).toEqual([]);
    }
  });

  test("a reply written before the conversation was opened is history, a few minutes or hours", () => {
    const { look, advance } = watch();
    look([msg("y", -86_400_000)]);
    const synced = [msg("y", -86_400_000), msg("r", -(CLOCK_SKEW_MS + 30_000), "Written four minutes before.")];
    look(synced);
    advance(5000);
    expect(look(synced).read).toEqual([]);
  });

  test("the person's own row stamped a minute ahead does not hide the reply below it", () => {
    const { look, advance } = watch();
    // The conversation opens with the person's message last, stamped by a clock a minute ahead.
    const asked = [msg("a", -300_000, "Earlier."), msg("u", 60_000, "Please fix it.", "user")];
    look(asked);
    advance(3000);
    // The agent's reply is stamped by its own clock, so below the person's row.
    const answered = [...asked, msg("r", 2_000, "Fixed.")];
    look(answered);
    advance(2000);
    expect(look(answered).read).toEqual(["r"]);
  });

  test("what finished while the window was hidden is not read when it is back, held already or synced after", () => {
    for (const synced of ["while hidden", "after"]) {
      const { look, advance } = watch();
      look([msg("h", -9_000)]);
      const messages = [msg("h", -9_000), msg("r", 100, "Done while you were away.")];
      look(synced === "after" ? [msg("h", -9_000)] : messages, { visible: false });
      advance(2000);
      expect(look(synced === "after" ? [msg("h", -9_000)] : messages, { visible: false })).toEqual({ read: [], recheckIn: null });
      advance(60_000);
      if (synced === "after") look([msg("h", -9_000)]);
      expect(look(messages).read).toEqual([]);
      advance(5000);
      expect(look(messages).read).toEqual([]);
    }
  });

  test("back in front of a turn that is still running, its answer is read", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)], { status: "working", live: true });
    look([msg("h", -9_000)], { visible: false, status: "working", live: true });
    advance(60_000);
    const back = [msg("h", -9_000), msg("n", 30_000, "Said while you were away.")];
    look(back, { status: "working", live: true });
    advance(10_000);
    const answered = [...back, msg("r", 69_000, "All done.")];
    look(answered, { status: "working", live: true });
    look(answered);
    advance(2000);
    expect(look(answered).read).toEqual(["r"]);
  });

  test("an open microphone makes the reply wait, and it is read when the microphone closes", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "Done.")];
    look(messages, { microphone: true });
    advance(2000);
    expect(look(messages, { microphone: true })).toEqual({ read: [], recheckIn: null });
    advance(20_000);
    expect(look(messages, { microphone: false }).read).toEqual(["r"]);
  });

  test("another window's pressed read delays a new reply, and it is read when that read is over", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "Done.")];
    look(messages, { otherWindow: true });
    advance(2000);
    expect(look(messages, { otherWindow: true })).toEqual({ read: [], recheckIn: OTHER_WINDOW_RECHECK_MS });
    advance(30_000);
    expect(look(messages, { otherWindow: true }).read).toEqual([]);
    advance(OTHER_WINDOW_RECHECK_MS);
    expect(look(messages, { otherWindow: false }).read).toEqual(["r"]);
  });

  test("a read in progress is never cut: the newest reply waits for the voice, and only the newest", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const first = [msg("h", -9_000), msg("a", 100, "First answer.")];
    look(first, { playing: true });
    advance(2000);
    expect(look(first, { playing: true })).toEqual({ read: [], recheckIn: null });
    // A newer reply arrives while the voice is busy: the older one is passed over for good.
    const both = [...first, msg("b", 3_000, "Second answer.")];
    look(both, { playing: true });
    advance(2000);
    expect(look(both, { playing: true })).toEqual({ read: [], recheckIn: null });
    advance(10_000);
    expect(look(both, { playing: false }).read).toEqual(["b"]);
    advance(1000);
    expect(look(both, { playing: false }).read).toEqual([]);
  });

  test("a reply that waited for the voice past the fresh time is dropped", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "Answer.")];
    look(messages, { playing: true });
    advance(2000);
    look(messages, { playing: true });
    advance(REPLY_FRESH_MS + 1000);
    expect(look(messages, { playing: false }).read).toEqual([]);
  });

  test("a reply that sat unchanged through an open turn holds still anew once the turn is over", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "The answer.")];
    look(messages, { status: "working", live: true });
    advance(30_000);
    expect(look(messages, { status: "working", live: true })).toEqual({ read: [], recheckIn: null });
    // The status says idle: the final words may still be on their way, so the reply waits its own settle time from now.
    expect(look(messages, { status: "idle" })).toEqual({ read: [], recheckIn: 1000 });
    advance(1000);
    expect(look(messages, { status: "idle" }).read).toEqual(["r"]);
  });

  test("while the agent's status has only just said idle the last reply holds still for longer", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const narration = [msg("h", -9_000), msg("n", 100, "Let me check the next file.")];
    expect(look(narration, { live: true }).recheckIn).toBe(REPLY_QUIET_MS);
    advance(2000);
    // The final answer syncs two seconds later: the narration is passed over, and the answer waits its own quiet time.
    const answered = [...narration, msg("f", 2_100, "All done, the tests pass.")];
    expect(look(answered, { live: true }).read).toEqual([]);
    advance(REPLY_QUIET_MS - 500);
    expect(look(answered, { live: true }).read).toEqual([]);
    advance(600);
    expect(look(answered, { live: true }).read).toEqual(["f"]);
  });

  test("nothing is read while the agent works, however long the reply has held still", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "I will start with the tests.")];
    for (let i = 0; i < 5; i++) {
      advance(10_000);
      expect(look(messages, { status: "working", live: true })).toEqual({ read: [], recheckIn: null });
    }
  });

  test("a reply that sat behind a turn that never ended is not read when the turn is finally called over", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "An old reply.")];
    look(messages, { status: "working", live: true });
    advance(60 * 60_000);
    look(messages, { status: "idle" });
    advance(2000);
    expect(look(messages, { status: "idle" }).read).toEqual([]);
  });

  test("a decision that blocks nothing, left unanswered, does not silence the reply", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("r", 100, "Done.")];
    look(messages, { blockingDecisions: 0 });
    advance(2000);
    expect(look(messages, { blockingDecisions: 0 }).read).toEqual(["r"]);
  });

  test("older messages that load later (scrolling up) are not read", () => {
    const { look, advance } = watch();
    look([msg("z", -100_000)]);
    const older = [msg("y", -500_000), msg("z", -100_000)];
    look(older);
    advance(5000);
    expect(look(older).read).toEqual([]);
  });

  test("the person's own messages, tool-only replies and code-only replies are not read", () => {
    const { look, advance } = watch();
    look([]);
    const messages = [msg("u", 20, "Please fix it.", "user"), msg("t", 30, ""), msg("c", 40, "```\ncode\n```"), msg("s", 50, "ok", "system")];
    look(messages);
    advance(5000);
    expect(look(messages).read).toEqual([]);
  });

  test("of the replies a turn wrote, only the last is read", () => {
    const { look, advance } = watch();
    look([msg("h", -9_000)]);
    const messages = [msg("h", -9_000), msg("b", 300), msg("a", 200)];
    look(messages);
    advance(2000);
    expect(look(messages).read).toEqual(["b"]);
    // The earlier reply is passed over for good, however long the watcher looks.
    for (let i = 0; i < 3; i++) {
      advance(5000);
      expect(look(messages).read).toEqual([]);
    }
  });

  test("the answer after seven progress lines is read, and the progress lines never are", () => {
    const { look, advance } = watch();
    look([]);
    const messages: ReturnType<typeof msg>[] = [];
    for (let i = 1; i <= 7; i++) {
      messages.push(msg(`step${i}`, i * 2000, "Checking the next file."));
      advance(2000);
      expect(look(messages, { status: "working", live: true })).toEqual({ read: [], recheckIn: null });
    }
    messages.push(msg("answer", 16_000, "All done, the tests pass."));
    advance(2000);
    expect(look(messages, { status: "working", live: true }).read).toEqual([]);
    // The turn ends: the answer settles, then it is read, and the narration never is.
    expect(look(messages, { status: "idle" }).recheckIn).not.toBeNull();
    advance(1500);
    expect(look(messages, { status: "idle" }).read).toEqual(["answer"]);
    advance(5000);
    expect(look(messages, { status: "idle" }).read).toEqual([]);
  });

  describe("a reply that is not newer than the newest tool call", () => {
    const call = (id: string, at: number, content = "") => ({ ...msg(id, at, content), toolCall: true });
    // A conversation that already holds a row: two rows landing in an empty one are history, whatever they carry.
    const h = msg("h", -9_000, "Earlier.");

    test("is not read when the turn ends on it: the line and the call in one row, or the call in a row of its own", () => {
      for (const turn of [[call("a", 0, "Let me look at the config first.")], [msg("a", 0, "Let me look at the config first."), call("t", 0)], [msg("a", 0, "Let me look at the config first."), call("t", 300)]]) {
        const { look, advance } = watch();
        look([h], { status: "working", live: true });
        look([h, ...turn], { status: "working", live: true });
        advance(500);
        for (let i = 0; i < 6; i++) {
          expect(look([h, ...turn], i < 3 ? { status: "idle", live: true } : {})).toEqual({ read: [], recheckIn: null });
          advance(REPLY_QUIET_MS);
        }
      }
    });

    test("is not read when the call joins its row while it holds still", () => {
      const { look, advance } = watch();
      look([h]);
      look([h, msg("a", 0, "Let me look at the config first.")]);
      advance(900);
      look([h, call("a", 0, "Let me look at the config first.")]);
      advance(5000);
      expect(look([h, call("a", 0, "Let me look at the config first.")]).read).toEqual([]);
    });

    test("leaves the answer after it to be read", () => {
      const { look, advance } = watch();
      look([h]);
      const turn = [call("a", 0, "Let me look at the config first."), msg("b", 10, "It was the port.")];
      look([h, ...turn]);
      advance(1000);
      expect(look([h, ...turn]).read).toEqual(["b"]);
    });

    test("an answer followed by one last call is not read", () => {
      const { look, advance } = watch();
      look([h]);
      const turn = [msg("b", 0, "It was the port."), call("t", 10)];
      look([h, ...turn]);
      advance(5000);
      expect(look([h, ...turn]).read).toEqual([]);
    });
  });

  test("a reply that pauses and then grows is read whole, once the turn ends", () => {
    const { look, advance } = watch();
    look([]);
    let messages = [msg("m", 0, "First part.")];
    look(messages, { status: "working", live: true });
    advance(4000);
    expect(look(messages, { status: "working", live: true }).read).toEqual([]);
    messages = [msg("m", 0, "First part. And the rest of it.")];
    advance(1000);
    look(messages);
    advance(1500);
    expect(look(messages).read).toEqual(["m"]);
  });

  test("a turn that starts again drops the reply that was settling", () => {
    const { look, advance } = watch();
    look([]);
    const messages = [msg("m", 0, "Let me check one more thing.")];
    look(messages);
    advance(500);
    look(messages, { status: "working", live: true });
    advance(5000);
    expect(look(messages, { status: "working", live: true }).read).toEqual([]);
  });

  test("switching conversation starts over and never reads the other's history", () => {
    const { look, advance } = watch();
    look([], {}, "c");
    look([msg("x", -9_000)], {}, "d");
    advance(5000);
    expect(look([msg("x", -9_000)], {}, "d").read).toEqual([]);
    // Going back to the first is a new opening too.
    look([msg("p", -5_000)], {}, "c");
    advance(5000);
    expect(look([msg("p", -5_000)], {}, "c").read).toEqual([]);
  });

  test("reset forgets the conversation, so turning the switch on again reads no history", () => {
    const { w, look, advance } = watch();
    look([]);
    w.reset();
    const now = [msg("a", -1000)];
    look(now);
    advance(5000);
    expect(look(now).read).toEqual([]);
  });
});
