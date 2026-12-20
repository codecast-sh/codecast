// Enhanced (Krisp) noise cancellation for outbound huddle microphones.
//
// Why this lives here rather than in `RoomOptions.audioCaptureDefaults`:
// 1. `@livekit/krisp-noise-filter` ships ~6.3 MB of inline WASM, so it must
//    stay out of the boot bundle and load only when a call opens a microphone.
// 2. Most DM huddles adopt a prewarmed room (`roomPrewarm.ts`), a walkie burst
//    clone (`callManager.ts`), or a lobby preview track (`guestRoom.ts`), each
//    published through `publishTrack(rawMediaStreamTrack)`. That sets
//    `userProvidedTrack = true` in `livekit-client` and skips `createTracks()`
//    (and therefore `audioCaptureDefaults.processor`). Attaching to the live
//    `LocalAudioTrack` covers every join and device-switch path uniformly.
// 3. Exactly ONE noise suppressor may touch the track. Krisp's `init()` turns
//    off browser `noiseSuppression` and `voiceIsolation`, and we re-assert that
//    across `restartTrack` (where Krisp's `restart()` does not re-apply
//    constraints) and restore `{ noiseSuppression: true, voiceIsolation: false }`
//    whenever Krisp is turned off, unsupported, or refused by a non-Cloud SFU.
import { ConnectionState, Track, type LocalAudioTrack, type Room } from "livekit-client";

export const KRISP_PROCESSOR_NAME = "livekit-noise-filter";

export type KrispModule = {
  isKrispNoiseFilterSupported: () => boolean;
  KrispNoiseFilter: (opts?: {
    quality?: "low" | "medium" | "high";
    useBVC?: boolean;
    bufferOverflowMs?: number;
    onBufferDrop?: () => void;
  }) => {
    name: string;
    init: (opts: any) => Promise<void>;
    restart: (opts: any) => Promise<void>;
    destroy: () => Promise<void>;
    onPublish?: (room: Room) => Promise<void>;
    setEnabled?: (enable: boolean) => Promise<boolean | undefined>;
    isEnabled?: () => boolean;
    processedTrack?: MediaStreamTrack;
  };
};

type KrispProcessor = ReturnType<KrispModule["KrispNoiseFilter"]>;

let customLoader: (() => Promise<KrispModule | null>) | null = null;
let cachedModule: Promise<KrispModule | null> | null = null;

/** Test seam: stand in for the 6.3 MB WASM bundle without touching the network or AudioWorklet. */
export function __setKrispLoaderForTest(loader: (() => Promise<KrispModule | null>) | null): void {
  customLoader = loader;
  cachedModule = null;
}

function browserSupportsAudioWorklet(): boolean {
  if (customLoader) return true;
  return (
    typeof window !== "undefined" &&
    typeof AudioContext === "function" &&
    typeof AudioWorkletNode === "function"
  );
}

function loadKrisp(): Promise<KrispModule | null> {
  if (customLoader) return customLoader();
  if (!browserSupportsAudioWorklet()) return Promise.resolve(null);
  cachedModule ??= import("@livekit/krisp-noise-filter")
    .then((m) => m as unknown as KrispModule)
    .catch(() => null);
  return cachedModule;
}

function micTrackOf(room: Room | null): LocalAudioTrack | null {
  if (!room) return null;
  const pub: any = room.localParticipant?.getTrackPublication?.(Track.Source.Microphone);
  const track: any = pub?.audioTrack ?? pub?.track ?? null;
  // Duck-type `setProcessor` so plain FakeRoom stand-ins in seam tests no-op cleanly.
  if (!track || typeof track.setProcessor !== "function") return null;
  return track as LocalAudioTrack;
}

async function applyFallbackConstraints(track: LocalAudioTrack): Promise<void> {
  const raw: MediaStreamTrack | undefined = (track as any)._mediaStreamTrack ?? track.mediaStreamTrack;
  try {
    if (typeof track.applyConstraints === "function") {
      await track.applyConstraints({ noiseSuppression: true, voiceIsolation: false });
    } else {
      await raw?.applyConstraints?.({ noiseSuppression: true, voiceIsolation: false } as MediaTrackConstraints);
    }
  } catch {}
}

async function applyKrispRawConstraints(track: LocalAudioTrack): Promise<void> {
  // Krisp's `init()` turns off browser noiseSuppression, but `restart()` on a
  // mid-call mic switch does not re-apply constraints to the newly opened
  // MediaStreamTrack. Explicitly keep browser suppression off while Krisp runs.
  const raw: MediaStreamTrack | undefined = (track as any)._mediaStreamTrack;
  try {
    await raw?.applyConstraints?.({ noiseSuppression: false, voiceIsolation: false } as MediaTrackConstraints);
  } catch {}
}

async function ensureRunningAudioContext(room: Room, track: LocalAudioTrack): Promise<boolean> {
  let ctx: AudioContext | undefined = (track as any).audioContext ?? (room as any).audioContext;
  if (!ctx && typeof AudioContext === "function") {
    try {
      ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48_000 });
      (room as any).audioContext = ctx;
    } catch {
      return false;
    }
  }
  if (!ctx) return false;
  if (!(track as any).audioContext) {
    track.setAudioContext?.(ctx);
  }
  // On Electron desktop the voice-host window receives join commands over IPC
  // without a local DOM click, so its AudioContext can start suspended.
  if (ctx.state === "suspended") {
    await Promise.resolve(ctx.resume?.()).catch(() => {});
  }
  return ctx.state !== "closed";
}

// Krisp's `onPublish` (which livekit-client's Room calls on every processor
// update) fires `this.setEnabled(true)` without awaiting it, so any failure in
// there (a server that refuses enhanced noise cancellation, a dispose mid-wait)
// is an unhandled rejection. Shadow `setEnabled` on the instance so every call,
// ours or the package's, settles to `false` instead of throwing.
function settleEnable(processor: KrispProcessor): KrispProcessor {
  const setEnabled = processor.setEnabled?.bind(processor);
  if (setEnabled) processor.setEnabled = (enable) => setEnabled(enable).catch(() => false);
  return processor;
}

// A FILTER THAT KEEPS FALLING BEHIND IS TAKEN OFF THE CALL.
//
// Krisp cleans the microphone on a worker thread and hands the audio thread
// what it has finished. Whenever the worker is held up (a busy machine, memory
// being paged in), the audio thread has nothing to play and sends silence, and
// the audio that then arrives late stays late: the delay only ever grows. The
// package's own answer, read from its source (0.4.6), is worse than the
// stall. At a quarter second behind it throws the buffered speech away and
// switches the filter off for 20 seconds, then 40, then 80, and after the
// fourth time for good, and all that while the microphone goes out with no
// suppression of any kind, because the browser's was turned off to make room
// for Krisp. Listeners hear a voice cut out and then change character, again
// and again.
//
// So it is told to give up sooner, at a delay still short of a stumble in
// conversation, and what happens then is decided here. The first time is taken
// for a busy moment (a join is one): the filter is rebuilt on the spot, which
// starts it again with no delay at all. The second time is this machine: the
// call goes back to the browser's own suppression and stays there, one change
// and then a steady voice. The next call tries Krisp again.
const FELL_BEHIND_MS = 120;
const STALLS_ALLOWED = 1;
const stalls = new WeakMap<object, number>();

/** How many times this room's filter fell behind. */
export function noiseFilterStalls(room: Room | null): number {
  return (room && stalls.get(room)) || 0;
}

/** Whether this room's filter was taken off for falling behind. */
export function noiseFilterFellBehind(room: Room | null): boolean {
  return noiseFilterStalls(room) > STALLS_ALLOWED;
}

// By the time this runs the package has switched the filter off, so the
// reconcile finds it attached and idle: it builds a fresh one, or, past the
// allowance, takes it off for good. It asks for what the person last asked
// for, so a stall that lands just after they turned the filter off cannot
// turn it back on.
function onFilterStall(room: Room): void {
  stalls.set(room, noiseFilterStalls(room) + 1);
  void syncRoomNoiseCancellation(room, wanted.get(room) ?? true);
}

const wanted = new WeakMap<object, boolean>();

// Serialize attach/detach per LocalAudioTrack so a join and a LocalTrackPublished
// event arriving in the same turn never instantiate two processors on one mic.
const inFlight = new WeakMap<object, Promise<boolean>>();

/**
 * Reconcile the room's published microphone with the user's noise-cancellation
 * preference. Resolves `true` when Krisp is actively filtering the mic, `false`
 * when browser `noiseSuppression` stands in instead.
 */
export function syncRoomNoiseCancellation(room: Room | null, enabled: boolean): Promise<boolean> {
  if (room) wanted.set(room, enabled);
  const track = micTrackOf(room);
  if (!room || !track) return Promise.resolve(false);
  const prev = inFlight.get(track) ?? Promise.resolve(false);
  const next = prev.then(
    () => reconcileTrack(room, track, enabled),
    () => reconcileTrack(room, track, enabled),
  );
  inFlight.set(track, next);
  return next;
}

async function reconcileTrack(room: Room, track: LocalAudioTrack, enabled: boolean): Promise<boolean> {
  const existing = track.getProcessor?.() as any;
  const hasKrisp = existing?.name === KRISP_PROCESSOR_NAME;

  if (!enabled || noiseFilterFellBehind(room)) {
    if (hasKrisp) {
      try {
        await existing.setEnabled?.(false);
      } catch {}
      await detachFilter(track);
    }
    await applyFallbackConstraints(track);
    return false;
  }

  if (hasKrisp) {
    if (existing.isEnabled?.()) {
      await applyKrispRawConstraints(track);
      return true;
    }
    // Attached but not filtering means the track went through `restartTrack`
    // (mic switch, unmute after a stopped mic), or the filter fell behind and
    // the package switched it off. Krisp's `restart()` builds a new WASM filter
    // node but keeps the "ready" flag of the old one, so enabling it throws
    // WASM_OR_WORKER_NOT_READY. A fresh processor waits for its own node, and
    // starts with nothing buffered.
    await detachFilter(track);
  }

  const mod = await loadKrisp();
  if (!mod || !mod.isKrispNoiseFilterSupported()) {
    await applyFallbackConstraints(track);
    return false;
  }

  if (!(await ensureRunningAudioContext(room, track))) {
    await applyFallbackConstraints(track);
    return false;
  }

  // One filter falls behind once. The package reports the same stall again for
  // every further stretch of delay until its switch-off reaches the audio
  // thread, and reports queued before a filter was replaced arrive after it.
  let stalled = false;
  const processor = settleEnable(
    mod.KrispNoiseFilter({
      quality: "high",
      bufferOverflowMs: FELL_BEHIND_MS,
      onBufferDrop: () => {
        if (stalled) return;
        stalled = true;
        onFilterStall(room);
      },
    }),
  );
  try {
    await track.setProcessor(processor as any);
    // If the track was already published before setProcessor ran, Room's
    // TrackProcessorUpdate listener calls `processor.onPublish(room)`. When the
    // processor attached ahead of publish or on a minimal Room stand-in, ensure
    // it binds and enables once connected.
    if (room.state === ConnectionState.Connected && !processor.isEnabled?.()) {
      await processor.onPublish?.(room);
      const ok = await processor.setEnabled?.(true);
      if (ok === false) throw new Error("Krisp not authorized on this server");
    }
    await applyKrispRawConstraints(track);
    return true;
  } catch {
    await detachFilter(track);
    await applyFallbackConstraints(track);
    return false;
  }
}

// A FILTER THAT WILL NOT COME OFF CLEANLY MUST NOT TAKE THE VOICE WITH IT.
//
// livekit-client's `stopProcessor` (2.21) stops the filter's output first, then
// awaits the filter's `destroy` and an `applyConstraints` on the raw capture,
// and only after both hands the raw capture back to the sender. When either
// throws, the sender keeps the stopped output: the publication still reads
// unmuted, the capture is still live, and nothing leaves the machine (measured
// in Chrome against the real package: 100 packets in two seconds before, 1
// after). Nothing in LiveKit notices, and only a new track, which is what a
// rejoin makes, brings the voice back. The ways off the filter are a stall's
// rebuild, a stall's switch to the browser's suppression and the person's own
// toggle, and on 2026-12-19 a voice on a Bluetooth headset whose filter fell
// behind went silent twice in a row until the person left and came back
// (ct-114721). So whatever the stop does, the filter is let go here and the
// raw capture goes back on the sender.
// What livekit's stop threw, kept for the call's audio watch to report
// (remoteAudio). Not reported from here: this module is in the guest /meet
// boot, which must not reach analytics and the store behind it.
const filterErrors: string[] = [];

/** The stop errors since the last ask, oldest first. */
export function takeNoiseFilterErrors(): string[] {
  return filterErrors.splice(0);
}

async function detachFilter(track: LocalAudioTrack): Promise<void> {
  try {
    await track.stopProcessor?.();
  } catch (err: any) {
    // Bounded: a guest /meet page has no watch to take them.
    if (filterErrors.length < 8) filterErrors.push(String(err?.name ?? "Error").slice(0, 32));
  }
  const left: any = track.getProcessor?.();
  if (left) {
    try {
      left.processedTrack?.stop?.();
    } catch {}
    try {
      await left.destroy?.();
    } catch {}
    const t = track as any;
    t.processor = undefined;
    try {
      t.processorElement?.remove?.();
    } catch {}
    t.processorElement = undefined;
  }
  await putRawOnSender(track);
}

/** The raw capture back on the sender, when what the sender holds has stopped
 *  and no filter stands between them. A sender LiveKit itself let go of
 *  (`isUpstreamPaused`: the device went quiet) is LiveKit's to resume. */
async function putRawOnSender(track: LocalAudioTrack): Promise<boolean> {
  const t = track as any;
  const sender: RTCRtpSender | undefined = t.sender;
  const raw: MediaStreamTrack | undefined = t._mediaStreamTrack;
  if (!sender || t.isUpstreamPaused || track.getProcessor?.()) return false;
  if (sender.track?.readyState === "live" || raw?.readyState !== "live" || sender.track === raw) return false;
  try {
    await sender.replaceTrack(raw);
    return true;
  } catch {
    return false;
  }
}

/** What the room's microphone sender is holding: `live` while it carries a
 *  capture that is running, `ended` when it holds a stopped one or none while
 *  the microphone reads open, `paused` when LiveKit let go of it because the
 *  device stopped delivering. Null with no published microphone. */
export function micSenderState(room: Room | null): "live" | "ended" | "paused" | null {
  const track = micTrackOf(room) as any;
  if (!track?.sender) return null;
  if (track.isUpstreamPaused) return "paused";
  return track.sender.track?.readyState === "live" ? "live" : "ended";
}

/**
 * Get this side's voice out again after the watch found it not leaving.
 *
 * A sender holding a stopped capture gets the raw one back, with the filter
 * taken off for the rest of the call: a filter that broke the sender once is
 * this machine's filter misbehaving, the same verdict as falling behind
 * twice. A capture that ended, or a device LiveKit let go of, or packets that
 * stopped with everything reading live, gets a fresh capture from the same
 * device. Resolves once the attempt settles; the next beat judges it.
 */
export async function repairMicSender(room: Room | null): Promise<void> {
  const track = micTrackOf(room);
  if (!room || !track) return;
  const t = track as any;
  const raw: MediaStreamTrack | undefined = t._mediaStreamTrack;
  if (micSenderState(room) === "ended" && track.getProcessor?.()) {
    stalls.set(room, STALLS_ALLOWED + 1);
    await syncRoomNoiseCancellation(room, wanted.get(room) ?? true);
    if (micSenderState(room) === "live") return;
  }
  if (micSenderState(room) === "ended" && raw?.readyState === "live" && (await putRawOnSender(track))) return;
  try {
    await track.restartTrack?.();
  } catch {
    return;
  }
  // A restart hands the filter a new capture it does not enable by itself.
  await syncRoomNoiseCancellation(room, wanted.get(room) ?? true);
}

/** True when Krisp is currently attached and enabled on the room's microphone. */
export function isKrispActiveOnRoom(room: Room | null): boolean {
  const track = micTrackOf(room);
  if (!track) return false;
  if ((track as any).enhancedNoiseCancellation) return true;
  const proc = track.getProcessor?.() as any;
  return proc?.name === KRISP_PROCESSOR_NAME && (proc.isEnabled ? !!proc.isEnabled() : true);
}
