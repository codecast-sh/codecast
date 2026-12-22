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
  now?: () => number;
};

/** What to read. `text` is the message's speakable text as this device has it:
 *  the device's own voice reads it, the vendor voice never does (the server
 *  builds that from the stored message). */
export type ReadAloudRequest = { messageId: string; text: string };

/** The reasons a person may be told. Others fall back to the device's voice or fail. */
const REFUSAL_LINES: Partial<Record<ReadAloudRefusal, string>> = {
  off: "Read aloud is off",
  refused: "Read aloud isn't available for this team",
  denied: "Can't read this message",
  empty: "Nothing to read in this message",
};
const NO_VOICE = "No voice available here";
const PLAY_FAILED = "Read aloud stopped";
/** Longest a failed vendor stays remembered, so a fixed key is noticed. */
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
  let vendorDown: { reason: ReadAloudRefusal; until: number } | null = null;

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
      () => {
        if (id === run) throw new Error(PLAY_FAILED);
        return false;
      },
    );
  };

  /** The vendor voice, chunk by chunk. Returns the refusal when nothing played yet. */
  const vendor = async (id: number, messageId: string): Promise<{ ok: true } | { ok: false; refusal: ReadAloudRefusal; error: string; played: boolean }> => {
    const { fetchChunk, playAudio } = host;
    if (!fetchChunk || !playAudio) return { ok: false, refusal: "unconfigured", error: NO_VOICE, played: false };
    const fetchAt = (n: number) => fetchChunk(messageId, n).catch((): SpeakChunkResult => ({ ok: false, reason: "failed", error: "Read aloud failed" }));
    let pending = fetchAt(0);
    let played = false;
    for (let n = 0; ; n++) {
      const got = await pending;
      if (id !== run) return { ok: true };
      if (!got.ok) return { ok: false, refusal: got.reason, error: got.error, played };
      const more = n + 1 < got.chunks;
      if (more) pending = fetchAt(n + 1);
      set({ phase: "playing", voice: "vendor" });
      played = true;
      let finished: boolean;
      try {
        finished = await play(id, playAudio(got.audio, got.mime));
      } catch (e) {
        return { ok: false, refusal: "failed", error: e instanceof Error ? e.message : PLAY_FAILED, played };
      }
      if (!finished) return { ok: true };
      if (!more) return { ok: true };
    }
  };

  const system = async (id: number, text: string): Promise<boolean> => {
    const { chunks } = speakChunks(text);
    if (!chunks.length) return false;
    set({ phase: "playing", voice: "system" });
    for (const chunk of chunks) {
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
      try {
        const skipVendor = !!vendorDown && vendorDown.until > now() && !FINAL.has(vendorDown.reason);
        const v = skipVendor ? null : await vendor(id, req.messageId);
        if (id !== run) return;
        if (v && !v.ok) {
          if (FINAL.has(v.refusal) || v.played) {
            error = REFUSAL_LINES[v.refusal] ?? v.error;
          } else {
            vendorDown = { reason: v.refusal, until: now() + VENDOR_MEMORY_MS };
            error = REFUSAL_LINES[v.refusal] ?? null;
          }
        }
        // Nothing played by the vendor, and no reason that forbids another voice: the device reads it.
        const spoke = v?.ok === true || (v && !v.ok && (v.played || FINAL.has(v.refusal)));
        if (!spoke && host.speakSystem && req.text) {
          error = null;
          await system(id, req.text);
        } else if (!spoke && !error) {
          error = NO_VOICE;
        }
      } catch (e) {
        if (id !== run) return;
        error = e instanceof Error ? e.message : PLAY_FAILED;
      }
      if (id !== run) return;
      current = null;
      state = { ...state, error };
      next();
    })();
  };

  return {
    get state() {
      return state;
    },
    start(req) {
      queue = [];
      begin(req);
    },
    enqueue(req) {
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

export type ReplyWatcher = {
  /**
   * Feed the conversation as the screen holds it. `ready` is false until its
   * messages have loaded. `notBefore` is when this conversation was opened: a
   * message stamped at or before it is history even if it loads later (a cache
   * that hydrates after the first look). Returns the ids to read now, in
   * order, and when to look again (null when nothing is waiting to settle).
   */
  observe(input: { conversationId: string | null; ready: boolean; messages: readonly WatchedMessage[]; notBefore?: number }): { read: string[]; recheckIn: number | null };
  /** The conversation was left or the switch turned off: forget everything. */
  reset(): void;
};

export function createReplyWatcher(opts: { now?: () => number; settleMs?: number; speakable: (content: string | null | undefined) => boolean }): ReplyWatcher {
  const now = opts.now ?? Date.now;
  const settleMs = opts.settleMs ?? REPLY_SETTLE_MS;
  let conv: string | null = null;
  /** The newest message there when the conversation opened: nothing at or before it is ever read. */
  let floor: number | null = null;
  const baseline = new Set<string>();
  const done = new Set<string>();
  const waiting = new Map<string, { length: number; since: number }>();

  const reset = () => {
    conv = null;
    floor = null;
    baseline.clear();
    done.clear();
    waiting.clear();
  };

  return {
    reset,
    observe({ conversationId, ready, messages, notBefore }) {
      if (conversationId !== conv) {
        reset();
        conv = conversationId;
      }
      if (!conv || !ready) return { read: [], recheckIn: null };
      if (floor === null) {
        // First sight of this conversation: everything here is history.
        floor = messages.reduce((m, x) => Math.max(m, x.timestamp), notBefore ?? 0);
        for (const m of messages) baseline.add(m.id);
        return { read: [], recheckIn: null };
      }
      const t = now();
      const read: string[] = [];
      let recheckIn: number | null = null;
      for (const m of [...messages].sort((a, b) => a.timestamp - b.timestamp)) {
        if (m.role !== "assistant" || baseline.has(m.id) || done.has(m.id) || m.timestamp <= floor) continue;
        if (!opts.speakable(m.content)) continue;
        const length = (m.content ?? "").length;
        const seen = waiting.get(m.id);
        if (!seen || seen.length !== length) {
          waiting.set(m.id, { length, since: t });
          recheckIn = Math.min(recheckIn ?? settleMs, settleMs);
          continue;
        }
        const left = seen.since + settleMs - t;
        if (left > 0) {
          recheckIn = Math.min(recheckIn ?? left, left);
          continue;
        }
        waiting.delete(m.id);
        done.add(m.id);
        read.push(m.id);
      }
      return { read, recheckIn };
    },
  };
}
