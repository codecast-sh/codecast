// One transcription run, on however many microphones it is handed.
//
// This is the shared middle of the two things that transcribe: the huddle
// scribe (lib/calls/transcription) attaches every audio track in a LiveKit
// room, and the recorder (lib/calls/recorder) attaches one local microphone.
// Everything between the recognizer and the server is identical for both and
// lives here: which tracks have a pipe open, what to do when one drops,
// appending completed utterances, the rolling caption tail, and the silence
// beat on which live routes deliver.
//
// It is a FACTORY, not a module singleton, because a person can record the
// meeting in the room while sitting in a huddle. Two runs, two sets of pipes,
// two flush clocks, one policy — the alternative was a second copy of that
// policy that would drift the first time either side was tuned.
//
// The recognizer itself is lib/calls/asrPipe: one websocket per track, PCM in,
// VAD boundaries and completed utterances out. Nothing here touches audio.
// The phone, which has no AudioContext, hands the engine its own opener for a
// PCM session it feeds from the native mic tap (attachPcm).
import { api } from "@codecast/convex/convex/_generated/api";
import { SCRIBE_BEAT_MS } from "@codecast/shared/contracts";
import { openAsrPipe, type AsrPipe, type AsrPipeEvents } from "./asrPipe";

export type ConvexHandle = {
  mutation: (fn: any, args: any) => Promise<any>;
  action: (fn: any, args: any) => Promise<any>;
};

// Silence long enough to count as a conversational gap. The endpointer closes
// a turn at ENDPOINT_SILENCE_MS (1.2 s); a gap is a real lull, not a pause.
export const GAP_MS = 2_500;
export const FLUSH_MIN_INTERVAL_MS = 8_000;
// The hold limit: how long undelivered words may wait for a lull before the
// engine flushes mid-conversation. Also unwedges a pipe whose VAD sticks with
// `speaking` true, which would otherwise block delivery forever.
export const MAX_HOLD_MS = 30_000;
// The hold limit while every fed agent is mid-turn. The server holds context
// for a busy agent anyway and delivers it when the turn ends, so a flush in
// that window only spends a mutation and an action to be told to wait; the
// engine flushes rarely instead. A line that names an agent flushes on the
// next lull as usual, so an ask reaches a working agent at once.
export const WORKING_HOLD_MS = 180_000;

/** What the engine knows about the agents the words go to, asked at every
 *  tick. `busy` is true only while EVERY fed agent is mid-turn (one idle
 *  agent wants the lull cadence); `addressed` says whether a spoken line
 *  names one of them. Both read the store on the caller's side. */
export type ScribePacing = {
  busy(): boolean;
  addressed(text: string): boolean;
};

/** Whether the gap watcher flushes on this tick. Pure, so the cadence is one
 *  readable rule with tests: never within FLUSH_MIN_INTERVAL_MS of the last
 *  flush; then on a lull, or when the oldest words have waited the hold
 *  limit. A busy room of agents that nobody addressed gets only the long
 *  hold, never the lull. */
export function flushDue(opts: {
  sinceFlushMs: number;
  anySpeaking: boolean;
  quietForMs: number | null;
  heldForMs: number | null;
  busy: boolean;
  addressed: boolean;
}): boolean {
  if (opts.sinceFlushMs < FLUSH_MIN_INTERVAL_MS) return false;
  const waitForTurn = opts.busy && !opts.addressed;
  const quiet = !opts.anySpeaking && opts.quietForMs !== null && opts.quietForMs >= GAP_MS;
  const limit = waitForTurn ? WORKING_HOLD_MS : MAX_HOLD_MS;
  const heldTooLong = opts.heldForMs !== null && opts.heldForMs >= limit;
  return (quiet && !waitForTurn) || heldTooLong;
}

/** A segment the server refused or the network dropped, waiting for the gap
 *  watcher's next tick to send it again. `at` is the first failure, so the
 *  age bound counts from the words, not from the latest retry. */
export type FailedAppend<S = unknown> = { at: number; segment: S };
// The retry list is small and short-lived: a transcript the server keeps
// refusing must not grow it for the length of a call.
export const APPEND_RETRY_MAX = 20;
export const APPEND_RETRY_MAX_AGE_MS = 60_000;

/** Fold freshly failed appends into the retry list under both bounds. Pure:
 *  returns the list to keep and how many segments were given up on, which
 *  the caller surfaces as a lasting status error. */
export function settleFailedAppends<S>(
  queue: FailedAppend<S>[],
  failed: FailedAppend<S>[],
  now: number,
): { queue: FailedAppend<S>[]; dropped: number } {
  const all = [...queue, ...failed].filter((f) => now - f.at < APPEND_RETRY_MAX_AGE_MS);
  const kept = all.slice(-APPEND_RETRY_MAX);
  return { queue: kept, dropped: queue.length + failed.length - kept.length };
}
/** How much of the transcript the status snapshot carries: enough for a
 *  caption strip or a recording pill, never the transcript itself. */
const TAIL = 6;

/** How long a microphone whose recognizer was refused waits for the next try:
 *  5 s, doubling to a minute. One refused key must not cost that person the
 *  rest of the huddle, and a deployment that refuses every key must not be
 *  asked every few seconds. */
export function failedRetryMs(failures: number): number {
  return Math.min(5_000 * 2 ** (failures - 1), 60_000);
}
/** How long after a drop (token expiry, a transient loss) the pipe reopens. */
const DROPPED_RETRY_MS = 1_000;

/** Opens one recognizer for one microphone, with the engine's clock and events. */
export type AsrPipeOpener = (o: { convex: ConvexHandle; roomKey: string; clock: () => number; events: AsrPipeEvents }) => AsrPipe;

/** Where a run's words go from its first line. `face: false` seats a fed
 *  agent without its video avatar (convex/callFace.ts). */
export type ScribeRoute = { kind: "session" | "doc" | "slack"; target: string; mode: "live" | "after"; face?: boolean };

export type ScribeStatus = {
  active: boolean;
  transcriptId: string | null;
  trackCount: number;
  error: string | null;
  /** Rolling caption tail, newest last. */
  tail: Array<{ speaker: string; text: string }>;
  /** When this run started (wall clock), null while idle. What a room-level
   *  "stop transcribing" is compared against: only an opt-out switched on
   *  AFTER this ends the run (lib/calls/autoScribe). */
  startedAt: number | null;
};

const IDLE: ScribeStatus = {
  active: false,
  transcriptId: null,
  trackCount: 0,
  error: null,
  tail: [],
  startedAt: null,
};

export type ScribeEngine = {
  subscribe(cb: () => void): () => void;
  getStatus(): ScribeStatus;
  /** Open the transcript. Returns its id, or null when this client is not
   *  the scribe: the server refused, somebody else's run is live in the room
   *  ("observer"), or the huddle turned transcription off and this was an
   *  `auto` start. Null means nothing was armed — attach nothing. */
  start(opts: {
    convex: ConvexHandle;
    roomKey: string;
    routes?: ScribeRoute[];
    auto?: boolean;
    pacing?: ScribePacing;
    /** Hold the room's scribe lease (transcriptLease.scribeBeat): beat every
     *  SCRIBE_BEAT_MS while a recognizer is open. A run that stops beating
     *  is adopted by another seated client. The huddle scribe sets it; a
     *  recording holds its own lease instead. */
    lease?: boolean;
  }): Promise<string | null>;
  /** Put a microphone on the run. `key` is the caller's handle for it and the
   *  only thing `detach` needs. A repeat attach with the same track is
   *  ignored; with a different track it replaces the pipe, because a
   *  restarted microphone keeps its publication and stops its old track. A
   *  key waiting to reopen on this same track is left to its wait. Returns
   *  whether a pipe was opened. */
  attach(key: string, track: MediaStreamTrack, speakerId: string, speakerName: string): boolean;
  /** The same, for a microphone with no MediaStreamTrack to read (the phone):
   *  `open` builds the pipe, and runs again when a dropped pipe reopens, as
   *  long as `alive` says the mic it reads is still open. */
  attachPcm(key: string, open: AsrPipeOpener, speakerId: string, speakerName: string, alive?: () => boolean): void;
  detach(key: string): void;
  /** Detach after committing what the pipe heard and waiting (bounded) for
   *  its last words, which are appended as usual. */
  finishPipe(key: string): Promise<void>;
  /** Milliseconds since `start`, which is the clock every segment offset uses. */
  elapsed(): number;
  stop(opts?: { keepLive?: boolean; graceful?: boolean }): Promise<void>;
};

export function createScribeEngine(): ScribeEngine {
  let status: ScribeStatus = IDLE;
  const subscribers = new Set<() => void>();
  function emit(patch: Partial<ScribeStatus>) {
    status = { ...status, ...patch };
    for (const cb of subscribers) cb();
  }

  let convex: ConvexHandle | null = null;
  let roomKey = "";
  let transcriptId: string | null = null;
  let startedAt = 0;
  // Zero on the record's clock: segment t0/t1 are offsets from the huddle's
  // start, and one huddle is many runs (handoffs, adoptions, off and on).
  let epoch = 0;
  const pipes = new Map<string, AsrPipe>();
  // The source each pipe reads (a track, or a phone's opener). A key whose
  // track changed under it (LiveKit restarts a mic on a device change and
  // stops the old track without an `ended` event) must reopen on the new
  // one, or the pipe hears silence for the rest of the huddle.
  const pipeSources = new Map<string, unknown>();
  // Keys whose pipe dropped or was refused, waiting to open a fresh one on the
  // same source. Detaching or finishing the key calls the reopen off.
  const reopening = new Map<string, { source: unknown; timer: ReturnType<typeof setTimeout> }>();
  // Refusals in a row per key, cleared by its next words or its detaching.
  const failures = new Map<string, number>();
  /** The refusal status.error is showing, so that a recovery clears that and
   *  never a report of lost lines. */
  let refusal: string | null = null;
  let lastSpeechEndMs = 0;
  let anySegmentsSinceFlush = false;
  let addressedSinceFlush = false;
  let firstUnflushedAt = 0;
  let lastFlushAt = 0;
  let gapTimer: ReturnType<typeof setInterval> | null = null;
  let pacing: ScribePacing | null = null;
  let lease = false;
  let lastBeatAt = 0;
  type Segment = { speaker_id: string; speaker_name: string; text: string; t0: number; t1: number };
  let failedAppends: FailedAppend<Segment>[] = [];

  function nowMs(): number {
    return Date.now() - epoch;
  }

  // The one path words take to the server. A refused or dropped append keeps
  // its segments for the gap watcher's next tick; past the bounds the loss
  // stays visible in status.error rather than vanishing.
  function append(items: FailedAppend<Segment>[]) {
    const id = transcriptId;
    if (!convex || !id || items.length === 0) return;
    convex
      .mutation(api.transcripts.appendSegments, { transcript_id: id, segments: items.map((i) => i.segment) })
      .catch((err) => {
        const settled = settleFailedAppends(failedAppends, items, Date.now());
        failedAppends = settled.queue;
        if (settled.dropped > 0) {
          emit({ error: `${settled.dropped} line(s) never reached the transcript: ${String(err?.message ?? err).slice(0, 100)}` });
        }
      });
  }

  function cancelReopen(key: string) {
    const waiting = reopening.get(key);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    reopening.delete(key);
  }

  /** This key is no longer refused. The error stays while another one is. */
  function settleRefusal(key: string) {
    if (!failures.delete(key) || failures.size > 0) return;
    if (refusal !== null && status.error === refusal) emit({ error: null });
    refusal = null;
  }

  function detach(key: string) {
    closePipe(key);
    settleRefusal(key);
  }

  function closePipe(key: string) {
    cancelReopen(key);
    const pipe = pipes.get(key);
    if (!pipe) return;
    pipe.close();
    pipes.delete(key);
    pipeSources.delete(key);
    emit({ trackCount: pipes.size });
  }

  function attach(
    key: string,
    mediaTrack: MediaStreamTrack,
    speakerId: string,
    speakerName: string,
  ): boolean {
    return attachSource(key, mediaTrack, (o) => openAsrPipe({ ...o, track: mediaTrack }), () => mediaTrack.readyState === "live", speakerId, speakerName);
  }

  function attachSource(
    key: string,
    source: unknown,
    open: AsrPipeOpener,
    alive: () => boolean,
    speakerId: string,
    speakerName: string,
  ): boolean {
    if (!convex) return false;
    if (reopening.get(key)?.source === source) return false;
    if (pipes.has(key) && pipeSources.get(key) === source) return false;
    closePipe(key);
    // Dropping a pipe from the map IS closing it — they were two functions
    // doing almost the same thing, and the "almost" was the bug: a forgotten
    // pipe still holds a recognizer and, since capture starts at open(), an
    // AudioContext and a ScriptProcessor. Outside the map, `stop` can never
    // reach them, and the scribe re-attaches on every TrackSubscribed and
    // every reconnect — so a huddle where the mint keeps failing accumulates
    // them for its whole length. One function, so the two can never disagree.
    // Only ever this pipe: a replaced one must not take its successor down.
    const forget = () => {
      if (pipes.get(key) === pipe) closePipe(key);
    };
    const reopenIn = (ms: number) => {
      if (!status.active || pipes.get(key) !== pipe) return forget();
      forget();
      const timer = setTimeout(() => {
        reopening.delete(key);
        if (status.active && alive()) attachSource(key, source, open, alive, speakerId, speakerName);
      }, ms);
      reopening.set(key, { source, timer });
    };
    const pipe: AsrPipe = open({
      convex,
      roomKey,
      clock: nowMs,
      events: {
        onSpeechStop: () => {
          lastSpeechEndMs = Date.now();
        },
        onUtterance: ({ text, t0, t1 }) => {
          anySegmentsSinceFlush = true;
          settleRefusal(key);
          if (pacing?.addressed(text)) addressedSinceFlush = true;
          if (!firstUnflushedAt) firstUnflushedAt = Date.now();
          emit({ tail: [...status.tail, { speaker: speakerName, text }].slice(-TAIL) });
          append([{ at: Date.now(), segment: { speaker_id: speakerId, speaker_name: speakerName, text, t0, t1 } }]);
        },
        onError: (message) => emit({ error: message }),
        onFailed: (message) => {
          refusal = message;
          emit({ error: message });
          const refused = (failures.get(key) ?? 0) + 1;
          failures.set(key, refused);
          reopenIn(failedRetryMs(refused));
        },
        onDropped: () => reopenIn(DROPPED_RETRY_MS),
      },
    });
    pipes.set(key, pipe);
    pipeSources.set(key, source);
    emit({ trackCount: pipes.size });
    return true;
  }

  return {
    subscribe(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    getStatus: () => status,
    elapsed: nowMs,
    attach,
    attachPcm: (key, open, speakerId, speakerName, alive = () => true) => void attachSource(key, open, open, alive, speakerId, speakerName),
    detach,
    async finishPipe(key) {
      cancelReopen(key);
      const pipe = pipes.get(key);
      if (!pipe) return;
      await pipe.finish().catch(() => {});
      // Its own pipe, or a reopen scheduled by a drop while it finished.
      if (pipes.get(key) === pipe || !pipes.has(key)) detach(key);
    },

    async start(opts) {
      if (status.active) return transcriptId;
      convex = opts.convex;
      roomKey = opts.roomKey;
      const res = await opts.convex.mutation(api.transcripts.start, {
        room_key: opts.roomKey,
        routes: (opts.routes ?? []).map((r) => ({ ...r, sent_seq: 0 })),
        ...(opts.auto ? { auto: true } : {}),
      });
      // The server is the arbiter of who scribes (transcripts.start). Any
      // answer but "you" leaves this engine idle: opening pipes as an observer
      // would append every word a second time.
      if (!res?.transcript_id || (res.role && res.role !== "scribe")) {
        convex = null;
        roomKey = "";
        return null;
      }
      transcriptId = String(res.transcript_id);
      startedAt = Date.now();
      epoch = startedAt - (res.elapsed_ms ?? 0);
      lastSpeechEndMs = 0;
      anySegmentsSinceFlush = false;
      addressedSinceFlush = false;
      firstUnflushedAt = 0;
      lastFlushAt = Date.now();
      pacing = opts.pacing ?? null;
      lease = !!opts.lease;
      lastBeatAt = startedAt;
      failedAppends = [];
      failures.clear();
      refusal = null;
      emit({ active: true, transcriptId, error: null, tail: [], startedAt });

      // The gap watcher: flush the live routes when nobody has spoken for
      // GAP_MS, or when the oldest undelivered words have waited the hold
      // limit — whichever comes first (flushDue). FLUSH_MIN_INTERVAL_MS keeps
      // a stop-start conversation from spamming a routed agent. The hold
      // path fires between utterances, never mid-word: segments only exist
      // once the VAD closes them.
      gapTimer = setInterval(() => {
        if (!status.active || !transcriptId || !convex) return;
        // Words a previous append lost go first, so the flush below has them.
        if (failedAppends.length) append(failedAppends.splice(0));
        const now = Date.now();
        // No open recognizer means no words, whatever the seat says: let
        // the lease lapse so another client takes the room over. A pipe
        // retrying after a refusal counts once it has produced words.
        if (lease && [...pipes.keys()].some((k) => !failures.has(k)) && now - lastBeatAt >= SCRIBE_BEAT_MS) {
          lastBeatAt = now;
          convex.mutation(api.transcriptLease.scribeBeat, { transcript_id: transcriptId }).catch(() => {});
        }
        if (!anySegmentsSinceFlush) return;
        const due = flushDue({
          sinceFlushMs: now - lastFlushAt,
          anySpeaking: [...pipes.values()].some((p) => p.speaking),
          quietForMs: lastSpeechEndMs > 0 ? now - lastSpeechEndMs : null,
          heldForMs: firstUnflushedAt > 0 ? now - firstUnflushedAt : null,
          busy: pacing?.busy() ?? false,
          addressed: addressedSinceFlush,
        });
        if (due) {
          anySegmentsSinceFlush = false;
          addressedSinceFlush = false;
          firstUnflushedAt = 0;
          lastFlushAt = now;
          convex.mutation(api.transcripts.flush, { transcript_id: transcriptId }).catch(() => {});
        }
      }, 1000);
      return transcriptId;
    },

    /**
     * End this run.
     *
     * `keepLive` separates the two things stopping used to mean at once:
     * releasing the local machinery (pipes, timers) and declaring the
     * transcript OVER on the server. They come apart when the conversation
     * outlives this RUN — the call panel handoff moves a huddle to another
     * window, and the people being transcribed never saw a boundary. Ending
     * the record there would cut a transcript in half at a window edge.
     *
     * Resuming needs nothing more: `transcripts.start` is idempotent per room
     * ("one live transcript per room: a second Transcribe toggle joins the
     * existing run rather than forking the record"), so the window taking the
     * call over starts a run and lands back in the same row, continuing the
     * same numbering.
     */
    async stop(opts?: { keepLive?: boolean; graceful?: boolean }) {
      const id = transcriptId;
      const client = convex;
      // `graceful` spends up to a couple of seconds committing what each
      // recognizer has not closed yet — always the last utterance, and for
      // somebody who just pressed stop on a recording, often the sentence they
      // pressed it after. A huddle does not ask for this: its transcript ends
      // when the room empties, long after anyone stopped talking.
      if (opts?.graceful) {
        await Promise.all([...pipes.values()].map((p) => p.finish().catch(() => {})));
      }
      // One last try for words an append lost; the run is over after this.
      if (failedAppends.length) append(failedAppends.splice(0));
      for (const key of [...pipes.keys(), ...reopening.keys()]) detach(key);
      if (gapTimer) clearInterval(gapTimer);
      gapTimer = null;
      pacing = null;
      lease = false;
      transcriptId = null;
      emit({ active: false, transcriptId: null, trackCount: 0, tail: [], startedAt: null });
      if (client && id && !opts?.keepLive) {
        await client.mutation(api.transcripts.stop, { transcript_id: id }).catch(() => {});
      }
    },
  };
}
