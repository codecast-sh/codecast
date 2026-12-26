// Read aloud, the part both apps share: what plays when, and what stops it.
//
// The platform hands the controller up to three things: a way to fetch one
// chunk of a message from the server's vendor voice, a way to play that audio,
// and the device's own voice. The controller owns the rules a person can see:
//
// - One voice at a time. Starting a message stops whatever was playing.
// - The vendor voice first. With no key, a team the vendor may not receive, or
//   a message only this device can read, the device's voice reads it instead.
//   With neither, the person gets the one-line reason.
// - Chunks stream: while one plays the next is fetched, so a long reply starts
//   after one chunk, not after all of them.
// - Stop is immediate and final: nothing fetched late ever plays.
// - Never into an open microphone: the host's `busy` is asked before a message
//   starts and before each chunk, and what it names is said, not read.
// - A new reply read by itself (`startAuto`) never cuts what plays, and is
//   silent about every failure (nobody pressed anything, so nobody is told a
//   sound was refused). The day's allowance running out ends such reads for the
//   rest of the day, quietly, and the device's voice does not stand in for it.
// - One failure is one failure: only "no key on this deployment" is remembered
//   for every conversation, and a team the vendor may not receive from is
//   remembered for that team's conversations only.

import { READ_ALOUD_CUT_NOTE, speakableWalk, speakChunks, type ReadAloudRefusal, type SpeakChunkResult } from "./readAloud";

export type ReadAloudPhase = "idle" | "loading" | "playing";

export type ReadAloudState = {
  /** The message being read, or null when idle. */
  messageId: string | null;
  phase: ReadAloudPhase;
  /** Which voice is reading: the server's, or this device's. */
  voice: "vendor" | "system" | null;
  /** The last read that could not start, as one line, or null. */
  error: string | null;
};

export const READ_ALOUD_IDLE: ReadAloudState = { messageId: null, phase: "idle", voice: null, error: null };

/** One piece of audio or speech in progress. `dropped` is true for a clip that ended without a sound because `replaced` said so. */
export type ReadAloudPlayback = { done: Promise<void>; stop(): void; dropped?(): boolean };

export type ReadAloudHost = {
  /** One chunk of a stored message from the vendor voice. Absent: no vendor path. */
  fetchChunk?(messageId: string, chunk: number): Promise<SpeakChunkResult>;
  /**
   * Play fetched audio. Absent: the vendor voice cannot be heard here. A host that holds a clip back before it sounds (the
   * phone, until the app is in front) asks `replaced` at the moment it would start it, and drops the clip when it is true.
   */
  playAudio?(audio: ArrayBuffer, mime: string, replaced: () => boolean): ReadAloudPlayback;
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
  /** Run `fn` after `ms`, and give back what cancels it. A test injects its own clock; the default is the platform's timer. */
  after?(fn: () => void, ms: number): () => void;
};

/**
 * How long a part of a message is waited for. A part is at most 1200 characters,
 * about 80 seconds of speech, which the voice service makes in a few seconds
 * (it answers whole, not as a stream) and the app downloads as a clip of about
 * a megabyte. A slow but healthy answer, on a bad connection or a busy service,
 * takes under ten seconds, so 45 seconds is more than four times that: past it
 * nothing is coming and the person is told, not left on "Loading voice".
 */
export const READ_ALOUD_LOAD_LIMIT_MS = 45_000;
/** Said (or shown) when the reply was replaced before any of it was read: the "rest" note would be untrue. */
export const READ_ALOUD_CHANGED = "This reply changed before it was read.";
/** The line when a part did not come in time. */
export const READ_ALOUD_TOO_SLOW = "Read aloud took too long";

/** What to read. `text` is the message's speakable text as this device has it:
 *  the device's own voice reads it, the vendor voice never does (the server
 *  builds that from the stored message). */
export type ReadAloudRequest = {
  messageId: string;
  text: string;
  /** What the message belongs to (its conversation): a refusal for a team is remembered for it only. */
  scope?: string;
  /** Read by itself, not asked for: every failure is silent, and the day's allowance ending stops these reads for the day. */
  auto?: boolean;
  /**
   * How the stored message differs from the words this read began with, or
   * null: "grew" (it still starts as it did: a reply that is being written) or
   * "replaced". Asked between chunks and when the last one ends. A replaced
   * message is not read on (its next chunk would come from other words), and a
   * read that ended before the end of a message that grew says so. `chars` is
   * how much the voice was given in all: a message that grew while its first
   * chunks played, and was then read to its end, has nothing left to read.
   */
  drift?(chars?: number): ReadAloudDrift | null;
};

export type ReadAloudDrift = "grew" | "replaced";

/** How speakable text `after` differs from `before`, the words a read began with. A cut note at the end of `before` is not part of its words. */
export function readAloudDrift(before: string, after: string): ReadAloudDrift | null {
  if (after === before) return null;
  const stem = (before.endsWith(READ_ALOUD_CUT_NOTE) ? before.slice(0, -READ_ALOUD_CUT_NOTE.length) : before).trimEnd();
  return stem && after.startsWith(stem) ? "grew" : "replaced";
}

/** Where a read of these chunks ends: how many characters they hold together, and whether the last one already says that the rest was not read. */
export type SpokenEnd = { chars: number; noted: boolean };
export function spokenEnd(chunks: readonly string[]): SpokenEnd {
  return { chars: chunks.reduce((n, c) => n + c.length, 0), noted: chunks[chunks.length - 1]?.endsWith(READ_ALOUD_CUT_NOTE) ?? false };
}

/** The `drift` of a read of `content`, a message whose stored words are `now()` (undefined when it is not held). */
export function readAloudWatch(content: string | null | undefined, now: () => string | null | undefined): (chars?: number) => ReadAloudDrift | null {
  const first = speakableWalk(content);
  const before = first.text;
  return (chars) => {
    const stored = now();
    if (stored === undefined || stored === content) return null;
    const walk = speakableWalk(stored);
    const after = walk.text;
    // The words changed and the text holds a closing tag that drops what stood before it, real or quoted: which of them is real is not known
    // until the text is whole (a fence that closes later turns a quoted one into a mention), so the parts the service cuts may be other words.
    // Or a bracket block closed that was read as words until then: the part already fetched may be from inside it.
    if (walk.closer || walk.closed !== first.closed) return "replaced";
    // What was stored goes on from the words at the press: a reply being written. Its last sentence may read another way once it is
    // whole (half a list item, a heading, a link), and what stands before it may not.
    const settled = before.slice(0, Math.max(before.lastIndexOf("\n"), before.lastIndexOf(". ")) + 1);
    const grew = !!stored && stored.startsWith(content ?? "") && after.startsWith(settled);
    const drift = grew ? "grew" : readAloudDrift(before, after);
    return drift === "grew" && chars !== undefined && spokenEnd(speakChunks(after).chunks).chars <= chars ? null : drift;
  };
}

/** The reasons a person may be told. Others fall back to the device's voice or fail. */
const REFUSAL_LINES: Partial<Record<ReadAloudRefusal, string>> = {
  off: "Read aloud is off",
  refused: "Read aloud isn't available for this team",
  denied: "Can't read this message",
  empty: "Nothing to read in this message",
  limited: "Read aloud limit reached for today",
};
/** The one line when no voice that may speak the words is here. A host rejects with it and it reaches the person as written. */
export const READ_ALOUD_NO_VOICE = "No voice available here";
const NO_VOICE = READ_ALOUD_NO_VOICE;
const PLAY_FAILED = "Read aloud stopped";
/** The vendor failed this time: trying again may work. */
const FAILED = "Read aloud failed";
/** Longest a missing key (or a refused team) stays remembered, so a fixed one is noticed. */
const VENDOR_MEMORY_MS = 5 * 60_000;
/** How long a spent day's allowance stops the reads of new replies (the allowance is counted over a day). */
const AUTO_LIMIT_MEMORY_MS = 24 * 60 * 60_000;

export type ReadAloud = {
  readonly state: ReadAloudState;
  /** Read this message now, replacing what plays. */
  start(req: ReadAloudRequest): void;
  /** Read a new reply, only when nothing plays and the day's allowance has not run out: false when it did not start. */
  startAuto(req: ReadAloudRequest): boolean;
  /** Stop what plays. */
  stop(): void;
  subscribe(fn: (state: ReadAloudState) => void): () => void;
};

/** Refusals no other voice should paper over. */
const FINAL: ReadonlySet<ReadAloudRefusal> = new Set(["off", "denied", "empty"]);

export function createReadAloud(host: ReadAloudHost): ReadAloud {
  const now = host.now ?? Date.now;
  const listeners = new Set<(s: ReadAloudState) => void>();
  let state = READ_ALOUD_IDLE;
  /** Bumped by every start and stop: a late fetch or finished clip from before does nothing. */
  let run = 0;
  let current: ReadAloudPlayback | null = null;
  /** No key on the deployment: every message skips the vendor until then. */
  let unconfiguredUntil = 0;
  /** A team the vendor may not receive from, by the scope of its messages. */
  const refusedUntil = new Map<string, number>();
  /** The day's allowance ran out for a new reply: none is read until then. */
  let autoLimitedUntil = 0;

  const set = (next: Partial<ReadAloudState>) => {
    state = { ...state, ...next };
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
      (e) => {
        // A platform's own words never reach the person, but the line for no voice does.
        if (id === run) throw new Error(e instanceof Error && e.message === NO_VOICE ? NO_VOICE : PLAY_FAILED);
        return false;
      },
    );
  };

  /** The vendor voice, chunk by chunk. Returns the refusal when nothing played yet. */
  const vendor = async (id: number, req: ReadAloudRequest): Promise<{ ok: true; cut?: boolean; spoke?: boolean; chars?: number; noted?: boolean } | { ok: false; refusal: ReadAloudRefusal; error: string; played: boolean; busy?: boolean }> => {
    const { fetchChunk, playAudio } = host;
    const messageId = req.messageId;
    if (!fetchChunk || !playAudio) return { ok: false, refusal: "unconfigured", error: NO_VOICE, played: false };
    const fetchAt = async (n: number): Promise<SpeakChunkResult | { busy: string }> => {
      const why = await host.busy?.(n === 0);
      // Stop pressed while the question was out (the other windows take a moment to answer): nothing is requested.
      if (id !== run) return { ok: false, reason: "failed", error: "" };
      if (why) return { busy: why };
      return fetchChunk(messageId, n).catch((): SpeakChunkResult => ({ ok: false, reason: "failed", error: FAILED }));
    };
    // A part is waited for READ_ALOUD_LOAD_LIMIT_MS from when it is wanted: a late answer is dropped.
    const after = host.after ?? ((fn: () => void, ms: number) => {
      const h = setTimeout(fn, ms);
      return () => clearTimeout(h);
    });
    const within = (part: Promise<SpeakChunkResult | { busy: string }>): Promise<SpeakChunkResult | { busy: string }> =>
      new Promise((resolve) => {
        const cancel = after(() => resolve({ ok: false, reason: "failed", error: READ_ALOUD_TOO_SLOW }), READ_ALOUD_LOAD_LIMIT_MS);
        part.then(
          (got) => (cancel(), resolve(got)),
          () => (cancel(), resolve({ ok: false, reason: "failed", error: FAILED })),
        );
      });
    let pending = fetchAt(0);
    let played = false;
    for (let n = 0; ; n++) {
      // The last clip ended before the next part arrived: nothing sounds, and the person sees that it is loading.
      if (n > 0 && (await Promise.race([pending, null])) === null && id === run) set({ phase: "loading" });
      const got = await within(pending);
      if (id !== run) return { ok: true };
      if ("busy" in got) return { ok: false, refusal: "failed", error: got.busy, played, busy: true };
      if (!got.ok) return { ok: false, refusal: got.reason, error: got.error, played };
      const more = n + 1 < got.chunks;
      if (more) pending = fetchAt(n + 1);
      const open = await host.busy?.(false);
      if (id !== run) return { ok: true };
      if (open) return { ok: false, refusal: "failed", error: open, played, busy: true };
      // The message was replaced since the read began (also before its first part): this chunk is another text's, and it is not played.
      const replaced = () => req.drift?.() === "replaced";
      const spoke = played;
      if (replaced()) return { ok: true, cut: true, spoke };
      set({ phase: "playing", voice: "vendor" });
      played = true;
      let finished: boolean;
      try {
        const clip = playAudio(got.audio, got.mime, replaced);
        finished = await play(id, clip);
        if (finished && clip.dropped?.()) return { ok: true, cut: true, spoke };
      } catch (e) {
        return { ok: false, refusal: "failed", error: e instanceof Error ? e.message : PLAY_FAILED, played };
      }
      if (!finished) return { ok: true };
      if (!more) return { ok: true, chars: got.chars, noted: got.noted };
    }
  };

  /** The device's voice, part by part. `replaced` when the message was replaced since the read began: no part of it is read on, and `spoke` says whether any was. */
  const system = async (id: number, req: ReadAloudRequest): Promise<{ finished: boolean; replaced?: boolean; spoke?: boolean }> => {
    const { chunks } = speakChunks(req.text);
    if (!chunks.length) return { finished: false };
    set({ phase: "playing", voice: "system" });
    for (const [n, chunk] of chunks.entries()) {
      const why = await host.busy?.(n === 0);
      if (id !== run) return { finished: true };
      if (why) throw new Error(why);
      if (req.drift?.() === "replaced") return { finished: true, replaced: true, spoke: n > 0 };
      const finished = await play(id, host.speakSystem!(chunk));
      if (!finished) return { finished: true };
    }
    return { finished: true };
  };

  /** The note that the rest of a message was not read (or that it changed before any of it was): said by the device's voice, else the line to show. */
  const sayRest = async (id: number, note: string): Promise<string | null> => {
    const why = host.speakSystem ? await host.busy?.(false) : null;
    if (id !== run) return null;
    if (host.speakSystem && !why) {
      set({ phase: "playing" });
      try {
        await play(id, host.speakSystem(note));
        return null;
      } catch {}
    }
    return id === run ? note : null;
  };

  const begin = (req: ReadAloudRequest) => {
    halt();
    const id = run;
    set({ messageId: req.messageId, phase: "loading", voice: null, error: null });
    void (async () => {
      let error: string | null = null;
      try {
        const t = now();
        const skipped: ReadAloudRefusal | null = unconfiguredUntil > t ? "unconfigured" : req.scope && (refusedUntil.get(req.scope) ?? 0) > t ? "refused" : null;
        const v = skipped ? null : await vendor(id, req);
        if (id !== run) return;
        // The words were read to their end (a replaced message, or one that went on growing, is not whole).
        let finished = v?.ok === true;
        const end = v?.ok ? v : spokenEnd(speakChunks(req.text).chunks);
        let cut = v?.ok === true && !!v.cut;
        /** Nothing was read before the reply was replaced. */
        let unread = cut && v?.ok === true && !v.spoke;
        const refusal: ReadAloudRefusal | null = skipped ?? (v && !v.ok ? v.refusal : null);
        const played = !!v && !v.ok && v.played;
        const busy = !!v && !v.ok && !!v.busy;
        // Remembered: no key anywhere, and a refused team for its own messages. Nothing else is.
        if (!skipped && !played) {
          if (refusal === "unconfigured") unconfiguredUntil = now() + VENDOR_MEMORY_MS;
          else if (refusal === "refused" && req.scope) refusedUntil.set(req.scope, now() + VENDOR_MEMORY_MS);
        }
        const detail = v && !v.ok ? v.error : null;
        if (played || busy) error = detail;
        else if (refusal && refusal !== "unconfigured") error = REFUSAL_LINES[refusal] ?? detail;
        // Nothing played by the vendor, and no reason that forbids another voice: the device reads it.
        // The day's allowance of the vendor voice is spent: the device's voice reads it, with the limit said.
        const limited = refusal === "limited";
        // A new reply that met the spent allowance ends there: no device voice stands in, and the next ones wait for the day.
        const autoSpent = !!req.auto && limited && !played;
        if (autoSpent) autoLimitedUntil = now() + AUTO_LIMIT_MEMORY_MS;
        const spoke = v?.ok === true || played || (!!refusal && FINAL.has(refusal)) || busy || autoSpent;
        if (!spoke && host.speakSystem && req.text) {
          error = limited ? (REFUSAL_LINES.limited ?? null) : null;
          if (error) set({ error });
          const sys = await system(id, req).catch((e) => {
            // With no voice here either, the person is told what the vendor said: a day's limit, or a failure worth another try.
            const why = limited ? error : refusal === "failed" ? FAILED : null;
            throw why && e instanceof Error && e.message === NO_VOICE ? new Error(why) : e;
          });
          finished = sys.finished;
          if (sys.replaced) {
            cut = true;
            unread = !sys.spoke;
          }
        } else if (!spoke && !error) {
          error = NO_VOICE;
        }
        // Not when the last words said it already.
        if (id === run && !error && finished && !end.noted && (cut || req.drift?.(v?.ok ? end.chars : undefined))) error = await sayRest(id, unread ? READ_ALOUD_CHANGED : READ_ALOUD_CUT_NOTE);
      } catch (e) {
        if (id !== run) return;
        error = e instanceof Error ? e.message : PLAY_FAILED;
      }
      if (id !== run) return;
      current = null;
      // Nobody asked for a new reply to be read: whatever went wrong with it is not shown.
      set({ ...READ_ALOUD_IDLE, error: req.auto ? null : error });
    })();
  };

  return {
    get state() {
      return state;
    },
    start: begin,
    startAuto(req) {
      if (state.phase !== "idle" || autoLimitedUntil > now()) return false;
      begin({ ...req, auto: true });
      return true;
    },
    stop() {
      halt();
      if (state.phase !== "idle" || state.error) set({ ...READ_ALOUD_IDLE });
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
