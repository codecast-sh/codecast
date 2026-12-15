// The phone scribe's state machine, with its world handed in: the call, the
// store, the getLive watch, the mic tap and the server. lib/calls/phoneScribe
// binds it to the real ones; tests bind it to fakes. No React Native here.
import type { AsrPcmSession } from "@codecast/web/lib/calls/asrPipe";
import type { AsrPipeOpener, ConvexHandle, ScribeEngine, ScribePacing } from "@codecast/web/lib/calls/scribeEngine";
import { feedTargetsOf } from "@codecast/web/lib/calls/scribePacing";
import { decidePhoneScribe } from "./phoneScribeRule";

export type PhoneCallView = {
  phase: "idle" | "connecting" | "connected" | "error";
  /** Connected, with LiveKit getting the media back after a drop. */
  reconnecting?: boolean;
  roomKey: string | null;
  muted: boolean;
  participants: Array<{ identity: string; name: string; phone: boolean; isLocal: boolean }>;
};

export type LiveView = { startedBy: string | null; routes?: Array<{ kind: string; target: unknown }> };

export type MicTapLike = {
  setSink(sink: ((samples: Int16Array, sampleRate: number) => void) | null): void;
  close(): void;
};

/** A tap, or why there is none: `permanent` when this binary cannot tap the
 *  mic at all, `transient` when the OS refused it this time. */
export type MicTapOpen = { tap: MicTapLike } | { unavailable: "permanent" | "transient" };

export type PhoneScribeDeps = {
  engine: ScribeEngine;
  convex: ConvexHandle;
  call(): PhoneCallView;
  meId(): string | null;
  roomFlags(roomKey: string): { transcribe_off?: boolean; transcribe_off_at?: number | null } | undefined;
  /** transcripts.getLive for one room: undefined while loading, null with no record. */
  watchLive(roomKey: string, onLive: (live: LiveView | null | undefined) => void): () => void;
  openTap(): Promise<MicTapOpen>;
  openSession(o: Parameters<AsrPipeOpener>[0]): AsrPcmSession;
  flush(transcriptId: string): Promise<unknown>;
  release(roomKey: string): Promise<unknown>;
  /** How the run waits on the agents it feeds (web's storePacing). */
  pacing(feedTargets: () => readonly string[]): ScribePacing;
  now(): number;
  later(fn: () => void, ms: number): void;
};

export const MIC_KEY = "local:mic";
// A start that did not make this phone the scribe (refused, observer, off)
// waits before asking again: reconcile runs on every call-snapshot change.
// So does a mic the OS refused for now.
export const RETRY_MS = 10_000;
// A recognizer that failed on a working mic (a refused mint, a dead socket)
// opens again after this, doubling each time up to the cap.
export const PIPE_RETRY_MS = 1_000;
export const PIPE_RETRY_MAX_MS = 60_000;
// A pipe that lived this long was working: its failure starts the wait over.
export const PIPE_HEALTHY_MS = 60_000;
// Silence fed after a mute so the turn being spoken closes, before the mic is
// closed: a muted huddle opens no mic (no indicator, no frames, no billing).
export const MUTE_TAIL_MS = 1_000;
// How long a hang-up or hand-over waits on the flush: offline, it never
// answers, and the next call must not wait behind it.
export const FLUSH_WAIT_MS = 3_000;

/** The room this phone sits in: connected, or reconnecting to the same room. */
function seatedRoom(call: PhoneCallView): string | null {
  return call.phase === "connected" || call.phase === "connecting" ? call.roomKey : null;
}

export function createPhoneScribe(d: PhoneScribeDeps) {
  const { engine } = d;
  let watchedRoom: string | null = null;
  let unwatchLive: (() => void) | null = null;
  let live: LiveView | null | undefined;
  let tap: MicTapLike | null = null;
  // This binary cannot tap the mic: never take a seat it cannot fill. Kept
  // for the app's life; the binary does not change under it.
  let tapUnavailable = false;
  let busy = false;
  let retryAt = 0;
  let micRetryAt = 0;
  let lastAttachAt = 0;
  let pipeFailures = 0;
  let mutedAt = 0;

  function watchRoom(roomKey: string | null): void {
    unwatchLive?.();
    unwatchLive = null;
    watchedRoom = roomKey;
    live = undefined;
    if (!roomKey) return;
    unwatchLive = d.watchLive(roomKey, (next) => {
      if (next === undefined) return;
      live = next;
      reconcile();
    });
  }

  // One thing at a time: a start, a hand-over or a stop runs to its end
  // before anything else is decided. The engine emits all through a graceful
  // stop, and a decision taken mid-stop would cut its last line off.
  let op: Promise<void> | null = null;
  function run(fn: () => Promise<void>): void {
    busy = true;
    // A step that throws (a native module, a mutation) is over like any other:
    // the next reconcile decides again.
    op = fn().catch(() => {}).finally(() => {
      busy = false;
      op = null;
      reconcile();
    });
  }

  // End this phone's part in the run. Graceful: commit the line being spoken
  // (the tap still feeding it) and flush the words to the run's agents while
  // this phone is still the scribe, since the server refuses its writes once
  // the run moves on or the room ends. Then the hand-over, if any: Convex
  // applies one client's mutations in order, so it lands after both.
  async function retire(o: { graceful: boolean; keepLive: boolean; releaseRoom?: string }): Promise<void> {
    const id = engine.getStatus().transcriptId;
    await engine.stop({ keepLive: o.keepLive, graceful: o.graceful });
    if (o.graceful && id) {
      await Promise.race([d.flush(id).catch(() => {}), new Promise<void>((r) => d.later(r, FLUSH_WAIT_MS))]);
    }
    if (o.releaseRoom) await d.release(o.releaseRoom).catch(() => {});
    tap?.close();
    tap = null;
  }

  function reconcile(): void {
    if (busy) return;
    const call = d.call();
    const roomKey = seatedRoom(call);
    if (roomKey !== watchedRoom) {
      retryAt = 0;
      micRetryAt = 0;
      pipeFailures = 0;
      watchRoom(roomKey);
      if (engine.getStatus().active) return run(() => retire({ graceful: true, keepLive: true }));
    }
    if (!roomKey) return;
    const meId = d.meId();
    const flags = d.roomFlags(roomKey);
    const status = engine.getStatus();
    if (!call.muted) mutedAt = 0;
    const verdict = decidePhoneScribe({
      roomKey,
      // Reconnecting holds whatever is running (decideAutoScribe holds while
      // not connected), so a network blip neither ends the run nor starts one.
      connected: call.phase === "connected" && !call.reconnecting,
      // The phone has no walkie: every seat it holds was taken on purpose.
      deliberate: true,
      transcribeOff: !!flags?.transcribe_off,
      transcribeOffAt: flags?.transcribe_off_at ?? null,
      scribeStartedAt: status.startedAt,
      rosterIds: call.participants.map((p) => p.identity),
      phoneIds: call.participants.filter((p) => p.phone || p.isLocal).map((p) => p.identity),
      meId,
      live: live === undefined ? undefined : live && { startedBy: live.startedBy },
      scribeActive: status.active,
    });
    if (verdict === "start" && !tapUnavailable && meId && d.now() >= retryAt) run(() => begin(roomKey, meId));
    // Adopted by someone else: its writes would be refused, so nothing to save.
    else if (verdict === "yield") run(() => retire({ graceful: false, keepLive: true }));
    else if (verdict === "stop") run(() => retire({ graceful: false, keepLive: false }));
    else if (verdict === "release") run(() => retire({ graceful: true, keepLive: true, releaseRoom: roomKey }));
    else if (status.active && call.muted) {
      if (!tap) return;
      if (!mutedAt) {
        mutedAt = d.now();
        d.later(reconcile, MUTE_TAIL_MS);
      } else if (d.now() - mutedAt >= MUTE_TAIL_MS) run(closeMic);
    }
    // The run is ours but nothing feeds it: unmuted, the OS refused the mic a
    // moment ago, or the recognizer on it failed (the engine forgets a failed pipe).
    else if (status.active && status.trackCount === 0 && meId) {
      if (tap && micRetryAt <= lastAttachAt) {
        if (d.now() - lastAttachAt >= PIPE_HEALTHY_MS) pipeFailures = 0;
        pipeFailures++;
        const wait = Math.min(PIPE_RETRY_MS * 2 ** (pipeFailures - 1), PIPE_RETRY_MAX_MS);
        micRetryAt = d.now() + wait;
        d.later(reconcile, wait);
      } else if (d.now() >= micRetryAt) run(() => attachMic(roomKey, meId));
    }
  }

  async function begin(roomKey: string, meId: string): Promise<void> {
    const pacing = d.pacing(() => feedTargetsOf(live));
    const id = await engine.start({ convex: d.convex, roomKey, auto: true, pacing }).catch(() => null);
    if (!id) {
      retryAt = d.now() + RETRY_MS;
      d.later(reconcile, RETRY_MS);
      return;
    }
    if (!d.call().muted) await attachMic(roomKey, meId);
  }

  async function closeMic(): Promise<void> {
    await engine.finishPipe(MIC_KEY);
    tap?.close();
    tap = null;
    mutedAt = 0;
  }

  async function attachMic(roomKey: string, meId: string): Promise<void> {
    const opened: MicTapOpen = tap ? { tap } : await d.openTap();
    // The mic can take a while (a permission sheet, the audio session): the
    // call may have ended or moved rooms by the time it opens.
    if (seatedRoom(d.call()) !== roomKey || !engine.getStatus().active) {
      if ("tap" in opened && opened.tap !== tap) opened.tap.close();
      return;
    }
    if (!("tap" in opened)) {
      if (opened.unavailable === "permanent") {
        tapUnavailable = true;
        await retire({ graceful: false, keepLive: true, releaseRoom: roomKey });
      } else {
        micRetryAt = d.now() + RETRY_MS;
        d.later(reconcile, RETRY_MS);
      }
      return;
    }
    const micTap = opened.tap;
    tap = micTap;
    mutedAt = 0;
    lastAttachAt = d.now();
    const me = d.call().participants.find((p) => p.isLocal);
    engine.attachPcm(
      MIC_KEY,
      (o) => {
        const session = d.openSession(o);
        // The tap hears the microphone whether or not the huddle is muted, so
        // a muted mic is fed silence: nothing said is heard, and a turn spoken
        // just before muting still closes.
        micTap.setSink((samples, rate) => session.feedInt16(d.call().muted ? new Int16Array(samples.length) : samples, rate));
        return session;
      },
      meId,
      me?.name || "Me",
      // A reopen after a drop only on the mic this pipe was opened on.
      () => tap === micTap,
    );
  }

  /** The call is ending: wait for the last line to be committed and flushed,
   *  so leaving the room (which ends its record) cannot cut it off. An op
   *  running now (a start) leads to the stop, so wait for each in turn. */
  async function finishForLeave(): Promise<void> {
    reconcile();
    while (op) await op;
  }

  return { reconcile, finishForLeave };
}
