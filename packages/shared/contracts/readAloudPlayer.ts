// Read aloud, the part both apps share: what plays when, and what stops it.
//
// The platform hands the controller up to three things: a way to fetch one
// chunk of a message from the server's vendor voice, a way to play that audio,
// and the device's own voice. The controller owns the rules a person can see:
//
// - One voice at a time. Starting a message stops whatever was playing, and
//   the reply watcher's queue never talks over a message the person asked for.
// - The vendor voice first. With no key, a team the vendor may not receive, or
//   a message only this device can read, the device's voice reads it instead.
//   With neither, the person gets the one-line reason.
// - Chunks stream: while one plays the next is fetched, so a long reply starts
//   after one chunk, not after all of them.
// - Stop is immediate and final: nothing fetched late ever plays.
// - Never into an open microphone: the host's `busy` is asked before a message
//   starts and before each chunk, and what it names is said, not read.
// - A new reply (auto-read) is read in silence about its failures, and one
//   the browser will not play without a press pauses auto-read until a press.
// - One failure is one failure: only "no key on this deployment" is remembered
//   for every conversation, and a team the vendor may not receive from is
//   remembered for that team's conversations only.

import { speakChunks, type ReadAloudRefusal, type SpeakChunkResult } from "./readAloud";

export type ReadAloudPhase = "idle" | "loading" | "playing";

export type ReadAloudState = {
  /** The message being read, or null when idle. */
  messageId: string | null;
  phase: ReadAloudPhase;
  /** Which voice is reading: the server's, or this device's. */
  voice: "vendor" | "system" | null;
  /** Replies waiting behind the one playing. */
  queued: number;
  /** The last read that could not start, as one line, or null. */
  error: string | null;
};

export const READ_ALOUD_IDLE: ReadAloudState = { messageId: null, phase: "idle", voice: null, queued: 0, error: null };

/** One piece of audio or speech in progress. */
export type ReadAloudPlayback = { done: Promise<void>; stop(): void };

export type ReadAloudHost = {
  /** One chunk of a stored message from the vendor voice. Absent: no vendor path. */
  fetchChunk?(messageId: string, chunk: number): Promise<SpeakChunkResult>;
  /** Play fetched audio. Absent: the vendor voice cannot be heard here. */
  playAudio?(audio: ArrayBuffer, mime: string): ReadAloudPlayback;
  /** The device's own voice. Absent: none here. */
  speakSystem?(text: string): ReadAloudPlayback;
  /**
   * Why nothing may be said now (an open microphone: dictation, a recording, a
   * huddle), as the line to show, or null. Asked before a message starts and
   * before each chunk. `first` is true for the first chunk of a message, where
   * a host may afford a slower question (the other windows) than between chunks.
   */
  busy?(first: boolean): string | null | Promise<string | null>;
  now?: () => number;
};

/** What to read. `text` is the message's speakable text as this device has it:
 *  the device's own voice reads it, the vendor voice never does (the server
 *  builds that from the stored message). */
export type ReadAloudRequest = {
  messageId: string;
  text: string;
  /** What the message belongs to (its conversation): a refusal for a team is remembered for it only. */
  scope?: string;
  /** A new reply read without a press: its failures are not shown. Set by `enqueue`. */
  auto?: boolean;
};

/** Said once when the browser would not play a new reply for want of a press. */
export const READ_ALOUD_BLOCKED = "Press Read aloud once to allow sound";

/** A host rejects playback with this when the platform refuses sound until the person acts. */
export class ReadAloudBlocked extends Error {
  constructor() {
    super(READ_ALOUD_BLOCKED);
    this.name = "ReadAloudBlocked";
  }
}
const isBlocked = (e: unknown) => e instanceof Error && e.name === "ReadAloudBlocked";

/** The reasons a person may be told. Others fall back to the device's voice or fail. */
const REFUSAL_LINES: Partial<Record<ReadAloudRefusal, string>> = {
  off: "Read aloud is off",
  refused: "Read aloud isn't available for this team",
  denied: "Can't read this message",
  empty: "Nothing to read in this message",
  limited: "Read aloud limit reached for today",
};
const NO_VOICE = "No voice available here";
const PLAY_FAILED = "Read aloud stopped";
/** Longest a missing key (or a refused team) stays remembered, so a fixed one is noticed. */
const VENDOR_MEMORY_MS = 5 * 60_000;
/** Replies queued behind the one playing. */
const MAX_QUEUE = 5;

export type ReadAloud = {
  readonly state: ReadAloudState;
  /** Read this message now, replacing what plays and anything queued. */
  start(req: ReadAloudRequest): void;
  /** Read this message after what plays now, or now when idle. */
  enqueue(req: ReadAloudRequest): void;
  /** Stop what plays and drop the queue. */
  stop(): void;
  subscribe(fn: (state: ReadAloudState) => void): () => void;
};

/** Refusals no other voice should paper over. */
const FINAL: ReadonlySet<ReadAloudRefusal> = new Set(["off", "denied", "empty"]);

export function createReadAloud(host: ReadAloudHost): ReadAloud {
  const now = host.now ?? Date.now;
  const listeners = new Set<(s: ReadAloudState) => void>();
  let state = READ_ALOUD_IDLE;
  let queue: ReadAloudRequest[] = [];
  /** Bumped by every start and stop: a late fetch or finished clip from before does nothing. */
  let run = 0;
  let current: ReadAloudPlayback | null = null;
  /** No key on the deployment: every message skips the vendor until then. */
  let unconfiguredUntil = 0;
  /** A team the vendor may not receive from, by the scope of its messages. */
  const refusedUntil = new Map<string, number>();
  /** The browser refused a new reply's sound: auto-read waits for a press. */
  let autoPaused = false;

  const set = (next: Partial<ReadAloudState>) => {
    state = { ...state, ...next, queued: queue.length };
    for (const fn of [...listeners]) fn(state);
  };

  const halt = () => {
    run++;
    const c = current;
    current = null;
    try {
      c?.stop();
    } catch {}
  };

  const play = (id: number, pb: ReadAloudPlayback): Promise<boolean> => {
    current = pb;
    return pb.done.then(
      () => id === run,
      (e: unknown) => {
        // A platform's own words never reach the person; only "needs a press" does.
        if (id === run) throw isBlocked(e) ? e : new Error(PLAY_FAILED);
        return false;
      },
    );
  };

  /** The vendor voice, chunk by chunk. Returns the refusal when nothing played yet. */
  const vendor = async (id: number, messageId: string): Promise<{ ok: true } | { ok: false; refusal: ReadAloudRefusal; error: string; played: boolean; blocked?: boolean; busy?: boolean }> => {
    const { fetchChunk, playAudio } = host;
    if (!fetchChunk || !playAudio) return { ok: false, refusal: "unconfigured", error: NO_VOICE, played: false };
    const fetchAt = async (n: number): Promise<SpeakChunkResult | { busy: string }> => {
      const why = await host.busy?.(n === 0);
      if (why) return { busy: why };
      return fetchChunk(messageId, n).catch((): SpeakChunkResult => ({ ok: false, reason: "failed", error: "Read aloud failed" }));
    };
    let pending = fetchAt(0);
    let played = false;
    for (let n = 0; ; n++) {
      const got = await pending;
      if (id !== run) return { ok: true };
      if ("busy" in got) return { ok: false, refusal: "failed", error: got.busy, played, busy: true };
      if (!got.ok) return { ok: false, refusal: got.reason, error: got.error, played };
      const more = n + 1 < got.chunks;
      if (more) pending = fetchAt(n + 1);
      const open = await host.busy?.(false);
      if (id !== run) return { ok: true };
      if (open) return { ok: false, refusal: "failed", error: open, played, busy: true };
      set({ phase: "playing", voice: "vendor" });
      played = true;
      let finished: boolean;
      try {
        finished = await play(id, playAudio(got.audio, got.mime));
      } catch (e) {
        return { ok: false, refusal: "failed", error: e instanceof Error ? e.message : PLAY_FAILED, played, blocked: isBlocked(e) };
      }
      if (!finished) return { ok: true };
      if (!more) return { ok: true };
    }
  };

  const system = async (id: number, text: string): Promise<boolean> => {
    const { chunks } = speakChunks(text);
    if (!chunks.length) return false;
    set({ phase: "playing", voice: "system" });
    for (const [n, chunk] of chunks.entries()) {
      const why = await host.busy?.(n === 0);
      if (id !== run) return true;
      if (why) throw new Error(why);
      const finished = await play(id, host.speakSystem!(chunk));
      if (!finished) return true;
    }
    return true;
  };

  const next = () => {
    const req = queue.shift();
    if (req) begin(req);
    else set({ ...READ_ALOUD_IDLE, error: state.error });
  };

  const begin = (req: ReadAloudRequest) => {
    halt();
    const id = run;
    set({ messageId: req.messageId, phase: "loading", voice: null, error: null });
    void (async () => {
      let error: string | null = null;
      let blocked = false;
      try {
        const t = now();
        const skipped: ReadAloudRefusal | null = unconfiguredUntil > t ? "unconfigured" : req.scope && (refusedUntil.get(req.scope) ?? 0) > t ? "refused" : null;
        const v = skipped ? null : await vendor(id, req.messageId);
        if (id !== run) return;
        const refusal: ReadAloudRefusal | null = skipped ?? (v && !v.ok ? v.refusal : null);
        const played = !!v && !v.ok && v.played;
        blocked = !!v && !v.ok && !!v.blocked;
        const busy = !!v && !v.ok && !!v.busy;
        // Remembered: no key anywhere, and a refused team for its own messages. Nothing else is.
        if (!skipped && !played) {
          if (refusal === "unconfigured") unconfiguredUntil = now() + VENDOR_MEMORY_MS;
          else if (refusal === "refused" && req.scope) refusedUntil.set(req.scope, now() + VENDOR_MEMORY_MS);
        }
        const detail = v && !v.ok ? v.error : null;
        if (played || blocked || busy) error = detail;
        else if (refusal && refusal !== "unconfigured") error = REFUSAL_LINES[refusal] ?? detail;
        // Nothing played by the vendor, and no reason that forbids another voice: the device reads it.
        // The day's allowance of the vendor voice is spent: a press is still read by the device's
        // voice, with the limit said. A new reply is not read at all, and says nothing.
        const limited = refusal === "limited";
        const spoke = v?.ok === true || played || (!!refusal && FINAL.has(refusal)) || blocked || busy || (limited && !!req.auto);
        if (!spoke && host.speakSystem && req.text) {
          error = limited ? (REFUSAL_LINES.limited ?? null) : null;
          if (error) set({ error });
          await system(id, req.text);
        } else if (!spoke && !error) {
          error = NO_VOICE;
        }
      } catch (e) {
        if (id !== run) return;
        blocked = isBlocked(e);
        error = e instanceof Error ? e.message : PLAY_FAILED;
      }
      if (id !== run) return;
      current = null;
      // A new reply fails in silence. The one thing worth saying is that sound needs a press.
      if (req.auto) {
        error = blocked ? READ_ALOUD_BLOCKED : null;
        if (blocked) autoPaused = true;
      }
      state = { ...state, error };
      next();
    })();
  };

  return {
    get state() {
      return state;
    },
    start(req) {
      // A press is the person acting: sound is allowed again.
      autoPaused = false;
      queue = [];
      begin({ ...req, auto: false });
    },
    enqueue(input) {
      if (autoPaused) return;
      const req = { ...input, auto: true };
      if (state.phase === "idle") {
        queue = [];
        begin(req);
        return;
      }
      if (state.messageId === req.messageId || queue.some((q) => q.messageId === req.messageId)) return;
      if (queue.length < MAX_QUEUE) queue.push(req);
      set({});
    },
    stop() {
      queue = [];
      halt();
      if (state.phase !== "idle" || state.error) set({ ...READ_ALOUD_IDLE });
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

// ── New replies ───────────────────────────────────────────────────────────

export type WatchedMessage = { id: string; role: string; timestamp: number; content?: string | null };

/** A reply must hold still this long before it is read: the reply is finished. */
export const REPLY_SETTLE_MS = 1_500;
/** While the agent's status is inside its idle grace (a daemon's idle can come a moment before the answer syncs), a reply holds still this long. */
export const REPLY_QUIET_MS = 4_000;
/** A reply seen longer ago than this when it comes up to be read is not new any more: it is passed over. */
export const REPLY_FRESH_MS = 5 * 60_000;
/** How far behind this device's clock the agent's machine may stamp a message and still be new in an empty conversation. */
export const CLOCK_SKEW_MS = 10 * 60_000;

export type ReplyWatcher = {
  /**
   * Feed the conversation as the screen holds it. `ready` is false until its
   * messages have loaded. What was in the conversation when it was first seen
   * is history, by its ids and the newest time among them, never by this
   * device's clock: a clock ahead of the agent's machine hides nothing. Only
   * a conversation that was empty at that moment has no time to go by, and
   * then a message stamped before `notBefore` (when it was opened), less the
   * skew a clock may have, is history, as are two or more rows arriving at once
   * (a cache that fills in after the first look). `working` is the app's verdict
   * that the agent's turn is running or waits on the person: nothing is read
   * until it ends, and then only the turn's last reply (the lines it wrote
   * between tool calls are the agent narrating, not the answer). `quiet` is
   * true while the turn has only just ended by the agent's own status, which
   * can run ahead of the answer: the last reply then holds still for longer
   * (REPLY_QUIET_MS) before it is read. `canRead` is
   * false while this window may not start a voice (hidden, in the background):
   * the reply waits, and is read when it turns true if it is still new.
   * Returns the ids to read now and when to look again (null when nothing is
   * waiting to settle).
   */
  observe(input: { conversationId: string | null; ready: boolean; messages: readonly WatchedMessage[]; notBefore?: number; working?: boolean; quiet?: boolean; canRead?: boolean }): { read: string[]; recheckIn: number | null };
  /** The conversation was left or the switch turned off: forget everything. */
  reset(): void;
};

export function createReplyWatcher(opts: { now?: () => number; settleMs?: number; speakable: (content: string | null | undefined) => boolean }): ReplyWatcher {
  const now = opts.now ?? Date.now;
  const settleMs = opts.settleMs ?? REPLY_SETTLE_MS;
  let conv: string | null = null;
  /** The newest time among what was there when the conversation was first seen: nothing at or before it is ever read. */
  let floor: number | null = null;
  /** Nothing was there when the conversation was first seen. */
  let emptyAtOpen = false;
  /** A row has shown up since: what fills in later is not a cache catching up. */
  let sawRows = false;
  const baseline = new Set<string>();
  const done = new Set<string>();
  const waiting = new Map<string, { length: number; since: number }>();
  /** When this device first saw each candidate reply. */
  const arrived = new Map<string, number>();

  const reset = () => {
    conv = null;
    floor = null;
    emptyAtOpen = false;
    sawRows = false;
    baseline.clear();
    done.clear();
    waiting.clear();
    arrived.clear();
  };

  return {
    reset,
    observe({ conversationId, ready, messages, notBefore, working, quiet, canRead = true }) {
      if (conversationId !== conv) {
        reset();
        conv = conversationId;
      }
      if (!conv || !ready) return { read: [], recheckIn: null };
      if (floor === null) {
        // First sight of this conversation: everything here is history.
        floor = messages.reduce((m, x) => Math.max(m, x.timestamp), 0);
        emptyAtOpen = messages.length === 0;
        for (const m of messages) baseline.add(m.id);
        return { read: [], recheckIn: null };
      }
      if (emptyAtOpen) {
        // A cache filling in after the first look arrives as several rows at once, and is history.
        const unseen = messages.filter((m) => !baseline.has(m.id));
        if (unseen.length >= 2 && !sawRows) {
          for (const m of unseen) baseline.add(m.id);
          floor = unseen.reduce((m, x) => Math.max(m, x.timestamp), floor);
          emptyAtOpen = false;
          return { read: [], recheckIn: null };
        }
        if (unseen.length) sawRows = true;
      }
      const after = emptyAtOpen ? Math.max(floor, (notBefore ?? 0) - CLOCK_SKEW_MS) : floor;
      const fresh = messages
        .filter((m) => m.role === "assistant" && !baseline.has(m.id) && !done.has(m.id) && m.timestamp > after && opts.speakable(m.content))
        .sort((a, b) => a.timestamp - b.timestamp);
      const t = now();
      // When each reply was first seen, whether or not the turn is over: a reply is as new as that.
      for (const m of fresh) if (!arrived.has(m.id)) arrived.set(m.id, t);
      // The turn is running: whatever it has said so far is narration or a draft.
      if (working) {
        waiting.clear();
        return { read: [], recheckIn: null };
      }
      const last = fresh[fresh.length - 1];
      if (!last) return { read: [], recheckIn: null };
      // Everything the turn said before its last reply is passed over for good.
      for (const m of fresh.slice(0, -1)) {
        done.add(m.id);
        waiting.delete(m.id);
      }
      const need = quiet ? Math.max(settleMs, REPLY_QUIET_MS) : settleMs;
      const length = (last.content ?? "").length;
      const seen = waiting.get(last.id);
      if (!seen || seen.length !== length) {
        waiting.set(last.id, { length, since: t });
        return { read: [], recheckIn: need };
      }
      const left = seen.since + need - t;
      if (left > 0) return { read: [], recheckIn: left };
      // Held still, but this window may not speak now: it waits for the next look.
      if (!canRead) return { read: [], recheckIn: null };
      waiting.delete(last.id);
      done.add(last.id);
      // Seen long ago and only now up to be read (a status that stuck, a window that was away): not new.
      if (t - (arrived.get(last.id) ?? t) > REPLY_FRESH_MS) return { read: [], recheckIn: null };
      return { read: [last.id], recheckIn: null };
    },
  };
}
