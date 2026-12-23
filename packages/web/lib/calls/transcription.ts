// The scribe: live, speaker-attributed transcription of a huddle.
//
// Runs entirely in the client that toggled Transcribe on. For every audio
// track in the room — the local mic and each subscribed remote track — it
// opens one OpenAI Realtime transcription websocket and streams that track's
// PCM. One track = one participant, so every piece of text arrives already
// attributed; there is no diarization step to be wrong.
//
// What this file OWNS is the room: which LiveKit tracks exist right now, and
// keeping the run's set of microphones equal to that set as people join,
// leave, mute and reconnect. Everything downstream of a microphone — the
// recognizers, the appended segments, the caption tail and the silence beat on
// which live routes deliver — is lib/calls/scribeEngine, which the recorder
// runs a second instance of on one local mic.
//
// Module singleton beside callManager, same pattern: components read the small
// status snapshot via subscribe/getSnapshot; nothing here touches the store
// except through convex mutations.
import { Room, RoomEvent, Track, TrackEvent, type LocalTrack } from "livekit-client";
import { callSpeakerName, isAgentFaceIdentity } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";
import { storePacing } from "./scribePacing";
import { traceScribeRepair } from "./scribeTrace";
import { createScribeEngine, type ConvexHandle, type ScribeRoute, type ScribeStatus } from "./scribeEngine";

export { GAP_MS, MAX_HOLD_MS, type ScribeStatus } from "./scribeEngine";

const engine = createScribeEngine();

/** The sessions the live transcript feeds right now, by route target. The
 *  server owns the route list (anyone in the room may add one); the seated
 *  client watches it (useCallSync) and hands the targets here, so the
 *  engine's pacing follows agents that joined after the run began. */
let feedTargets: string[] = [];

export function setScribeFeedTargets(targets: string[]): void {
  feedTargets = targets;
}

const pacing = storePacing(() => feedTargets, () => useInboxStore.getState());

let room: Room | null = null;
let roomListener: (() => void) | null = null;
/** Every pipe key the room opened, so a track that goes away can be matched
 *  back to it by track sid alone (LiveKit hands the sid to the unsubscribe
 *  event, never our key). */
const keysBySid = new Map<string, string>();

export function subscribeScribe(cb: () => void): () => void {
  return engine.subscribe(cb);
}

export function getScribeStatus(): ScribeStatus {
  return engine.getStatus();
}

function attachTrack(
  key: string,
  sid: string | undefined,
  track: MediaStreamTrack,
  speakerId: string,
  speakerName: string,
): boolean {
  if (sid) keysBySid.set(sid, key);
  // Nothing comes out of a stopped track. Its replacement is on the way (a
  // restart stops the old capture before it opens the new one).
  if (track.readyState === "ended") return false;
  return engine.attach(key, track, speakerId, speakerName);
}

/** The local mic track whose changes the run follows. Its MediaStreamTrack is
 *  replaced in place, under the same publication and sid, and the old one is
 *  stopped with no event the room reports: by a restart (headphones
 *  connecting, a picked mic), and by a noise filter that is attached, rebuilt
 *  or taken off (krispFilter), which is not a restart. A device change does
 *  both, the filter last, so following the restart alone left the pipe on the
 *  filter's stopped output and the scribe's own voice out of the transcript. */
let watchedMic: LocalTrack | null = null;
const onMicReplaced = () => attachRoomTracks();
const MIC_REPLACED = [TrackEvent.Restarted, TrackEvent.TrackProcessorUpdate] as const;
function watchLocalMic(track: LocalTrack | null) {
  if (track === watchedMic) return;
  for (const e of MIC_REPLACED) watchedMic?.off(e, onMicReplaced);
  watchedMic = track;
  for (const e of MIC_REPLACED) watchedMic?.on(e, onMicReplaced);
}

/** How often the run looks at the room without being told to. The events cover
 *  every replacement we know of; a track that moves without one costs that
 *  person this long, where it used to cost them the rest of the huddle. */
export const FOLLOW_ROOM_MS = 3_000;
let followTimer: ReturnType<typeof setInterval> | null = null;

/** Make the run's microphones the room's. Safe to call at any time: a pipe
 *  already on the right track is left alone. Returns whose pipe had to be
 *  opened. */
function attachRoomTracks(): { me: boolean; others: number } {
  const opened = { me: false, others: 0 };
  if (!room) return opened;
  // Local mic.
  const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
  const me = room.localParticipant;
  watchLocalMic(micPub?.track ?? null);
  if (micPub?.track?.mediaStreamTrack) {
    opened.me = attachTrack(
      `local:${micPub.trackSid}`,
      micPub.trackSid,
      micPub.track.mediaStreamTrack,
      me.identity,
      me.name || "Me",
    );
  }
  // Every subscribed remote audio track but an agent's face: its words are
  // already the agent's reply in the room's chat, and transcribing them would
  // hand the agent its own words back as the room talking.
  for (const p of room.remoteParticipants.values()) {
    if (isAgentFaceIdentity(p.identity)) continue;
    const pub = p.getTrackPublication(Track.Source.Microphone);
    if (pub?.isSubscribed && pub.track?.mediaStreamTrack) {
      const isNew = attachTrack(
        `${p.identity}:${pub.trackSid}`,
        pub.trackSid,
        pub.track.mediaStreamTrack,
        p.identity,
        // A guest is named the way the room marks them ("Ada (guest)"), so
        // the scribe's own caption tail says what the stored line will.
        callSpeakerName(p.identity, p.name || p.identity),
      );
      if (isNew) opened.others += 1;
    }
  }
  return opened;
}

/** Become the room's scribe, if the server says this client is it. Resolves
 *  true when a run is now live here; false when somebody else's run already
 *  covers the room, the huddle opted out (`auto` only), or the server
 *  refused — in which case no track was attached and nothing is held. */
// One start at a time: the switch and the auto-scribe can both ask in the
// same beat (switching back on clears the opt-out the auto-scribe watches),
// and two runs opening pipes would append every word twice.
let starting: Promise<boolean> | null = null;
export function startScribe(opts: Parameters<typeof startScribeOnce>[0]): Promise<boolean> {
  starting ??= startScribeOnce(opts).finally(() => {
    starting = null;
  });
  return starting;
}

async function startScribeOnce(opts: {
  convex: ConvexHandle;
  room: Room;
  roomKey: string;
  routes?: ScribeRoute[];
  auto?: boolean;
}): Promise<boolean> {
  if (engine.getStatus().active) return true;
  const id = await engine.start({
    convex: opts.convex,
    roomKey: opts.roomKey,
    routes: opts.routes,
    auto: opts.auto,
    pacing,
    lease: true,
  });
  if (!id) return false;
  room = opts.room;
  keysBySid.clear();

  attachRoomTracks();
  const onTrack = () => attachRoomTracks();
  room.on(RoomEvent.TrackSubscribed, onTrack);
  room.on(RoomEvent.LocalTrackPublished, onTrack);
  const onGone = (_t: unknown, pub: { trackSid?: string }) => {
    const key = pub?.trackSid ? keysBySid.get(pub.trackSid) : undefined;
    if (key) {
      engine.detach(key);
      keysBySid.delete(pub.trackSid!);
    }
  };
  room.on(RoomEvent.TrackUnsubscribed, onGone as any);
  followTimer = setInterval(() => {
    const { me, others } = attachRoomTracks();
    // A voice no event had brought: worth knowing which path skips its event.
    if (me || others) traceScribeRepair(opts.roomKey, me ? "me" : "other");
  }, FOLLOW_ROOM_MS);
  roomListener = () => {
    room?.off(RoomEvent.TrackSubscribed, onTrack);
    room?.off(RoomEvent.LocalTrackPublished, onTrack);
    room?.off(RoomEvent.TrackUnsubscribed, onGone as any);
  };
  return true;
}

/**
 * End this window's scribe run.
 *
 * `keepLive` passes straight through to the engine: it releases the local
 * machinery without declaring the transcript over on the server. The call panel
 * handoff is what needs it — the huddle carries on in another window, and a
 * transcript must not end at a window boundary the speakers never saw.
 */
export async function stopScribe(opts?: { keepLive?: boolean; graceful?: boolean }): Promise<void> {
  roomListener?.();
  roomListener = null;
  if (followTimer) clearInterval(followTimer);
  followTimer = null;
  watchLocalMic(null);
  room = null;
  keysBySid.clear();
  await engine.stop(opts);
}

// Dev console / e2e access to the real module instance (a dynamic import()
// of this file would be a second instance with its own empty state — the
// same trap __callManager documents).
if (typeof window !== "undefined" && import.meta.env.DEV) {
  (window as any).__scribe = {
    start: startScribe,
    stop: stopScribe,
    status: getScribeStatus,
  };
}
