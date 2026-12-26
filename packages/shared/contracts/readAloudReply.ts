// Reading a new reply aloud, by itself: the one rule for "may this reply be read
// now" (mayReadReply) and the watcher that follows a conversation and asks it.
// Web and phone both run this. Their runtimes only collect the facts: the
// agent's status and what waits on the person, whether this window may speak,
// and what the watcher cannot know for itself.
//
// A reply is read when the agent's turn is over, the reply has held still, it
// is new (first seen a moment ago, written a moment ago, and not before the
// conversation was opened) and nothing forbids a voice right now (an open
// microphone, a read already going here or in another window). A reply that must
// wait does, and is read when it may if it is still new. One that is not new is
// passed over for good.
//
// A window that is hidden or covered has left the conversation: coming back
// opens it again, and what the agent finished meanwhile is history. Nothing
// starts to speak because someone returned to a window.
//
// A read in progress is never cut. The watcher only ever holds the newest
// reply of a turn (what the turn said before it is passed over), so waiting for
// the voice is a queue of at most one: the newest reply is read when the voice
// is free, and one that waited past REPLY_FRESH_MS is dropped.
import { ACTIVE_AGENT_STATUSES } from "./agentStatus";

/** A reply must hold still this long before it is read: the reply is finished. */
export const REPLY_SETTLE_MS = 1_500;
/** While the agent's status is inside its idle grace (a daemon's idle can come a moment before the answer syncs), a reply holds still this long. */
export const REPLY_QUIET_MS = 4_000;
/** A reply first seen, or written, longer ago than this is not new any more. */
export const REPLY_FRESH_MS = 5 * 60_000;
/** How far behind this device's clock the agent's machine may stamp a reply written after the conversation was opened, once the agent was seen at work in it. */
export const CLOCK_SKEW_MS = 2 * 60_000;
/** While another window's pressed read plays, a reply looks again this often. */
export const OTHER_WINDOW_RECHECK_MS = 1_000;

/** What a conversation's row, its decisions and this window say, at one instant. */
export type ReplyFacts = {
  /** The agent's status as the app trusts it now (agentStatusAt), undefined when it says none. */
  status: string | undefined;
  /** The row is live by the app's one liveness rule (sessionLiveAt). For an agent that says it is not at work, this is the idle grace. */
  live: boolean;
  /** A message waits for the agent. */
  hasPending: boolean;
  /** The newest thing the agent did is a tool call that has not come back (toolCallIsWork). */
  toolCallOpen: boolean;
  /** A question the agent asked is open. */
  awaitingInput: boolean;
  /** Pending decisions the agent is blocked on. One that blocks nothing is not counted. */
  blockingDecisions: number;
  /** This window is shown and in front: not hidden, not a backgrounded app, nothing drawn over the conversation. */
  visible: boolean;
  /** A microphone is open: a huddle, a recording, dictation, a voice message. */
  microphone: boolean;
  /** Another window's pressed read is playing. */
  otherWindow: boolean;
  /** A read is going or loading here (pressed, or an earlier reply): it is never cut. */
  playing: boolean;
};

/** What the watcher knows about one reply, in milliseconds. */
export type ReplyTiming = {
  /** How long its text has held still. */
  stillFor: number;
  /** Since this window first saw it as a reply to read. */
  seenAgo: number;
  /** Since its own timestamp (the device's clock against the agent's). Negative when stamped ahead. */
  ownAgo: number;
  /** How long before the conversation was opened its own timestamp lies. Negative when after. */
  beforeOpen: number;
  /** The agent was seen at work since the conversation was opened, for as long as a settled turn needs to look settled: only then may a reply stamped before that be a clock running behind. */
  sawWork: boolean;
};

export type ReplyTurn = "open" | "live" | "over";

/**
 * Where the agent's turn stands. open: it is at work (an active status, a tool
 * call that has not come back, a message waiting for it) or waits on the person (a question, a permission, a
 * decision that blocks it): nothing is read. live: its status says it is done
 * but the app still holds the row live (the idle grace, which a daemon's idle
 * can come a moment before the answer syncs): the reply holds still longer.
 * over: the rest.
 */
export function replyTurnOf(f: Pick<ReplyFacts, "status" | "live" | "hasPending" | "toolCallOpen" | "awaitingInput" | "blockingDecisions">): ReplyTurn {
  if (f.blockingDecisions > 0 || f.awaitingInput || f.hasPending || f.toolCallOpen) return "open";
  if (f.status === "permission_blocked" || (f.status !== undefined && ACTIVE_AGENT_STATUSES.has(f.status))) return "open";
  return f.live ? "live" : "over";
}

export type ReplyVerdict =
  /** Read it now. */
  | { say: "read" }
  /** Not yet. `again` is when to ask again, null when what it waits for will say so itself (the turn ending, the microphone closing, the voice freed). */
  | { say: "wait"; again: number | null }
  /** It is not new, or nobody had the conversation in front when it was finished: passed over for good. */
  | { say: "skip" };

/** May this reply be read now: the one rule. Pure, the same on the web and on the phone. */
export function mayReadReply(f: ReplyFacts, t: ReplyTiming, settleMs: number = REPLY_SETTLE_MS): ReplyVerdict {
  const turn = replyTurnOf(f);
  if (turn === "open") return { say: "wait", again: null };
  const need = turn === "live" ? Math.max(settleMs, REPLY_QUIET_MS) : settleMs;
  if (t.stillFor < need) return { say: "wait", again: need - t.stillFor };
  if (!f.visible || t.seenAgo > REPLY_FRESH_MS || t.ownAgo > REPLY_FRESH_MS || t.beforeOpen > (t.sawWork ? CLOCK_SKEW_MS : 0)) return { say: "skip" };
  if (f.microphone || f.playing) return { say: "wait", again: null };
  if (f.otherWindow) return { say: "wait", again: OTHER_WINDOW_RECHECK_MS };
  return { say: "read" };
}

// ── The watcher ───────────────────────────────────────────────────────────

export type WatchedMessage = {
  id: string;
  role: string;
  timestamp: number;
  content?: string | null;
  /** The row carries a tool call: its text, and everything written before it, is the agent narrating. */
  toolCall?: boolean;
};

export type ReplyWatcher = {
  /**
   * Feed the conversation's last rows (a dozen is plenty: only the newest
   * reply is ever read) as the screen holds them. `ready` is false until its
   * messages have loaded. What was in the conversation when it was first seen
   * is history, by its ids: it is never read, and neither is a row written
   * before it was opened that turns up later (a page of history, a reconnect). Two or more rows arriving at
   * once into a conversation that was empty (a cache that fills in after the
   * first look) are history too, and so is a reply written before the
   * conversation was opened (less the skew of a clock, once the agent was seen
   * at work). A look with the window hidden or covered forgets all of it, so
   * the next one opens the conversation again. Nothing is read while
   * the turn is open, and then only its last reply (the lines it wrote between
   * tool calls are the agent narrating, not the answer). A reply that is not
   * newer than the newest tool call is never the answer, whatever the turn says:
   * an interrupted turn ends on such a line. So an answer followed by one last
   * tool call is not read either. `facts` are what the
   * runtime collects for mayReadReply.
   * Returns the ids to read now and when to look again (null when nothing is
   * waiting on the clock).
   */
  observe(input: { conversationId: string | null; ready: boolean; messages: readonly WatchedMessage[]; facts: ReplyFacts }): { read: string[]; recheckIn: number | null };
  /** The conversation was left or the switch turned off: forget everything. */
  reset(): void;
};

export function createReplyWatcher(opts: { now?: () => number; settleMs?: number; speakable: (content: string | null | undefined) => boolean }): ReplyWatcher {
  const now = opts.now ?? Date.now;
  let conv: string | null = null;
  /** When the conversation was first seen. */
  let openedAt: number | null = null;
  /** Nothing was there when the conversation was first seen. */
  let emptyAtOpen = false;
  /** A row has shown up since: what fills in later is not a cache catching up. */
  let sawRows = false;
  /** Since when the turn has been open, and whether it stayed so long enough to be more than a row that had not caught up. */
  let workSince: number | null = null;
  let sawWork = false;
  const baseline = new Set<string>();
  const done = new Set<string>();
  const waiting = new Map<string, { length: number; since: number }>();
  /** When this window first saw each candidate reply. */
  const arrived = new Map<string, number>();

  const reset = () => {
    conv = null;
    openedAt = null;
    emptyAtOpen = false;
    sawRows = false;
    workSince = null;
    sawWork = false;
    baseline.clear();
    done.clear();
    waiting.clear();
    arrived.clear();
  };

  return {
    reset,
    observe({ conversationId, ready, messages, facts }) {
      if (conversationId !== conv) {
        reset();
        conv = conversationId;
      }
      if (!conv || !ready) return { read: [], recheckIn: null };
      if (!facts.visible) {
        // Out of sight is out of the conversation: coming back opens it again.
        reset();
        return { read: [], recheckIn: null };
      }
      const t = now();
      if (replyTurnOf(facts) === "open") workSince ??= t;
      else if (workSince !== null) {
        if (t - workSince >= REPLY_QUIET_MS) sawWork = true;
        workSince = null;
      }
      if (openedAt === null) {
        // First sight of this conversation: everything here is history.
        openedAt = t;
        emptyAtOpen = messages.length === 0;
        for (const m of messages) baseline.add(m.id);
        return { read: [], recheckIn: null };
      }
      if (emptyAtOpen) {
        // A cache filling in after the first look arrives as several rows at once, and is history.
        const unseen = messages.filter((m) => !baseline.has(m.id));
        if (unseen.length >= 2 && !sawRows) {
          for (const m of unseen) baseline.add(m.id);
          emptyAtOpen = false;
          return { read: [], recheckIn: null };
        }
        if (unseen.length) sawRows = true;
      }
      const fresh = messages
        .filter((m) => m.role === "assistant" && !baseline.has(m.id) && !done.has(m.id) && opts.speakable(m.content))
        .sort((a, b) => a.timestamp - b.timestamp);
      // When each reply was first seen, whether or not the turn is over: a reply is as new as that.
      for (const m of fresh) if (!arrived.has(m.id)) arrived.set(m.id, t);
      // What was written up to the newest tool call is narration, and is passed over for good.
      const newestCall = messages.reduce((at, m) => (m.toolCall ? Math.max(at, m.timestamp) : at), -Infinity);
      while (fresh.length && fresh[0]!.timestamp <= newestCall) {
        const { id } = fresh.shift()!;
        done.add(id);
        waiting.delete(id);
      }
      const last = fresh[fresh.length - 1];
      if (!last) return { read: [], recheckIn: null };
      // The turn is running, or waits on the person: whatever it has said so far is narration or a draft.
      if (replyTurnOf(facts) === "open") {
        waiting.clear();
        return { read: [], recheckIn: null };
      }
      // Everything the turn said before its last reply is passed over for good.
      for (const m of fresh.slice(0, -1)) {
        done.add(m.id);
        waiting.delete(m.id);
      }
      const length = (last.content ?? "").length;
      const seen = waiting.get(last.id);
      if (!seen || seen.length !== length) waiting.set(last.id, { length, since: t });
      const since = waiting.get(last.id)!.since;
      const verdict = mayReadReply(
        facts,
        { stillFor: t - since, seenAgo: t - (arrived.get(last.id) ?? t), ownAgo: t - last.timestamp, beforeOpen: openedAt - last.timestamp, sawWork },
        opts.settleMs,
      );
      if (verdict.say === "wait") return { read: [], recheckIn: verdict.again };
      waiting.delete(last.id);
      done.add(last.id);
      return verdict.say === "read" ? { read: [last.id], recheckIn: null } : { read: [], recheckIn: null };
    },
  };
}
