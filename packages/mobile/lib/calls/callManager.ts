// Mobile media-plane owner — the RN sibling of web's lib/calls/callManager.
// One LiveKit Room lives here (module singleton, never React state); screens
// read the small snapshot via useSyncExternalStore and call these methods.
// The convex CONTROL PLANE is the same one web ships: joinRoom / heartbeat /
// leaveRoom / invite / respondInvite / mintAccessToken — mobile adds no
// server surface.
//
// RN differences from web, deliberately:
// - AudioSession: iOS needs an explicit AVAudioSession start before capture
//   and stop after (registerGlobals auto-configures the category).
// - No DOM <audio> pool — the native SDK plays subscribed audio itself.
// - No beforeunload — AppState is not a leave signal (backgrounding a call is
//   LEGITIMATE on a phone; the 45s server lease covers a killed app).
// - Camera flip and speakerphone toggle are first-class (phone ergonomics).
import { Room, RoomEvent, Track, ConnectionState } from "livekit-client";
import type { Participant, RemoteParticipant, LocalParticipant } from "livekit-client";
import { getLivekit, ensureLivekitGlobals, callsNativeAvailable } from "./livekitNative";
import { CALL_OVER, forgetFailedAsk, isConnectionLoss, rememberFailedAsk, repeatFailedAsk, untilConnected } from "@codecast/web/lib/calls/joinRetry";
import { bindCallReactions, unbindCallReactions } from "@codecast/web/lib/calls/callReactionStore";

const MOBILE_AUDIO_PUBLISH = {
  audioPreset: { maxBitrate: 96_000, priority: "high" as const },
  dtx: false,
  red: true,
};

const MOBILE_AUDIO_CAPTURE = {
  echoCancellation: true,
  noiseSuppression: true,
  voiceIsolation: false,
  autoGainControl: true,
  sampleRate: { ideal: 48_000 },
  channelCount: { ideal: 1 },
};
const audioSession = () => getLivekit()?.AudioSession ?? null;
import { api } from "@codecast/convex/convex/_generated/api";
import { convex } from "../convex";
import { CALL_HEARTBEAT_MS, humanizeConvexError, isRoomMachineryKind, localTranscribeLanguages } from "@codecast/shared/contracts";
import { finishRunningDictation } from "@codecast/shared/contracts/dictation";

export type CallPhase = "idle" | "connecting" | "connected" | "error";

export type CallSnapshot = {
  phase: CallPhase;
  roomKey: string | null;
  muted: boolean;
  cameraOn: boolean;
  frontCamera: boolean;
  speakerOn: boolean;
  speaking: string[];
  error: string | null;
  /** A permission-gated toggle in flight (the OS dialog may be up): the UI
   *  shows an "asking…" look instead of flipping the label optimistically. */
  pending: "mic" | "camera" | null;
  /** Connected, but the media link dropped and LiveKit is getting it back:
   *  the stage stays as it is, dimmed, and says so. */
  reconnecting: boolean;
  /** Still joining after longer than a join takes: a bad connection, and the
   *  join keeps trying. */
  stalled: boolean;
  /** Roster from the SFU (identity, name, flags) — the stage's truth. */
  participants: Array<{
    identity: string;
    name: string;
    image?: string;
    /** The seat is a phone (token metadata `client`), which can transcribe
     *  only its own mic; any other person's seat can scribe the whole room. */
    phone: boolean;
    isLocal: boolean;
    micMuted: boolean;
    hasCamera: boolean;
    hasScreen: boolean;
  }>;
};

const IDLE: CallSnapshot = {
  phase: "idle",
  roomKey: null,
  muted: true,
  cameraOn: false,
  frontCamera: true,
  speakerOn: true,
  speaking: [],
  error: null,
  pending: null,
  reconnecting: false,
  stalled: false,
  participants: [],
};

/** What the call says while it is joining, wherever that is drawn. */
export const joiningWords = (call: CallSnapshot) => (call.stalled ? "slow connection, still trying…" : "connecting…");
const JOIN_STALLED_MS = 5_000;

let snap: CallSnapshot = IDLE;
const subs = new Set<() => void>();
function emit(patch: Partial<CallSnapshot>) {
  snap = { ...snap, ...patch };
  for (const cb of subs) cb();
}
export function subscribeCall(cb: () => void): () => void {
  subs.add(cb);
  return () => subs.delete(cb);
}
export function getCallSnapshot(): CallSnapshot {
  return snap;
}

let room: Room | null = null;
let currentRoomKey: string | null = null;
// True while CallKit (expo-callkit-telecom) owns the AVAudioSession for the
// live call — see JoinOpts.callKitManaged.
let callKitOwnsAudio = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
// Join/leave generation guard — same race web hit: a continuation that
// resumes after an await must abandon when a newer join/leave superseded it.
let callGen = 0;

export function getRoom(): Room | null {
  return room;
}

// The avatar rides the LiveKit token: mintAccessToken stamps {image} into
// participant metadata, so every seat carries its own picture and no roster
// lookup is needed mid-call. Same contract web reads. A phone's token also
// carries `client: "phone"`.
function participantMeta(p: Participant): { image?: string; client?: string } {
  try {
    return (p.metadata ? JSON.parse(p.metadata) : null) ?? {};
  } catch {
    return {};
  }
}

function rebuildParticipants() {
  if (!room) {
    emit({ participants: [] });
    return;
  }
  // The room's machinery (a recording's egress, the agent-face worker) is
  // in the media room too, and is nobody to draw.
  const all: Participant[] = [room.localParticipant, ...room.remoteParticipants.values()].filter((p) => !isRoomMachineryKind(p.kind));
  emit({
    participants: all.map((p) => {
      const mic = p.getTrackPublication(Track.Source.Microphone);
      const cam = p.getTrackPublication(Track.Source.Camera);
      const scr = p.getTrackPublication(Track.Source.ScreenShare);
      const subscribed = (pub: any) => !!pub && (p.isLocal || pub.isSubscribed) && !!pub.track;
      const meta = participantMeta(p);
      return {
        identity: p.identity,
        name: p.name || p.identity,
        image: meta.image ?? undefined,
        phone: meta.client === "phone",
        isLocal: p === room!.localParticipant,
        micMuted: mic ? mic.isMuted : true,
        hasCamera: subscribed(cam) && !cam!.isMuted,
        hasScreen: subscribed(scr),
      };
    }),
  });
}

function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function startHeartbeat(roomKey: string) {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (snap.roomKey !== roomKey) return;
    convex
      .mutation(api.calls.heartbeat, {
        room_key: roomKey,
        muted: snap.muted,
        camera: snap.cameraOn,
        sharing: false,
        languages: localTranscribeLanguages(),
      })
      .then((res: any) => {
        // Lease swept while we were backgrounded/asleep: retake the seat, or
        // fall out honestly if authorization is gone.
        if (res?.ok === false && snap.roomKey === roomKey && snap.phase === "connected") {
          convex
            .mutation(api.calls.joinRoom, {
              room_key: roomKey,
              muted: snap.muted,
              languages: localTranscribeLanguages(),
            })
            .catch(() => void leaveCall({ hangup: false }));
        }
      })
      .catch(() => {});
  }, CALL_HEARTBEAT_MS);
}

async function teardownMedia() {
  stopHeartbeat();
  const gen = ++callGen;
  if (room) {
    room.removeAllListeners();
    // Its Disconnected handler went with the listeners.
    unbindCallReactions(room);
    try {
      await room.disconnect();
    } catch {}
    room = null;
  }
  currentRoomKey = null;
  // A join that started while we awaited disconnect owns the audio session
  // now — a trailing stop here would kill the NEW call's audio.
  if (gen === callGen && !callKitOwnsAudio) {
    try {
      await audioSession()?.stopAudioSession();
    } catch {}
  }
  callKitOwnsAudio = false;
  // Callers use this to detect whether they still own the call state: if a
  // newer join/leave bumped the gen during our awaits, their follow-up emit
  // would stomp it.
  return gen;
}

export type JoinOpts = {
  /** CallKit answered this call: it owns the AVAudioSession, so we must NOT
   *  start LiveKit's own (two owners = no audio). WebRTC's RTCAudioSession
   *  picks up CallKit's activation. */
  callKitManaged?: boolean;
  /** Join with the mic in this state. Default: the snapshot's current state
   *  (muted on a fresh app — the shoulder-tap contract). startHuddle passes
   *  false: ringing someone IS the intent to talk. */
  muted?: boolean;
};

export async function joinCall(roomKey: string, opts: JoinOpts = {}): Promise<void> {
  // The connecting-branch must also prove the live Room BELONGS to this key:
  // accepting a ring while connected elsewhere paints {connecting, roomKey:B}
  // while `room` is still call A's Room — without the currentRoomKey check
  // this guard would return and wedge "connecting…" forever.
  if (
    snap.roomKey === roomKey &&
    (snap.phase === "connected"
      ? currentRoomKey === roomKey
      : snap.phase === "connecting" && room !== null && currentRoomKey === roomKey)
  ) {
    return;
  }
  if (!callsNativeAvailable() || !ensureLivekitGlobals()) {
    emit({
      phase: "error",
      roomKey,
      error: "Huddles need an app update — install the latest build to join.",
    });
    return;
  }
  if (room) await teardownMedia();
  const gen = ++callGen;
  const superseded = (r?: Room) => {
    if (gen === callGen) return false;
    if (r && r !== room) void r.disconnect();
    return true;
  };
  emit({
    phase: "connecting",
    roomKey,
    error: null,
    reconnecting: false,
    stalled: false,
    speaking: [],
    cameraOn: false,
    participants: [],
    ...(opts.muted !== undefined ? { muted: opts.muted } : {}),
  });
  forgetFailedAsk();
  const stall = setTimeout(() => gen === callGen && emit({ stalled: true }), JOIN_STALLED_MS);
  // LiveKit reports a handshake that failed as a `Disconnected` too. Until the
  // room has been up once there is no call to lose, only a join to try again.
  let wasUp = false;
  // A dictation still recording keeps its words and lets go of the microphone
  // before the call takes it, so the huddle's audio never lands in a text box.
  const dictationDone = finishRunningDictation();
  try {
    await convex.mutation(api.calls.joinRoom, {
      room_key: roomKey,
      muted: snap.muted,
      languages: localTranscribeLanguages(),
    });
    if (superseded()) return;
    // `client`: this seat hears only its own mic (phoneScribeRule reads it).
    const minted = await untilConnected(() => convex!.action(api.calls.mintAccessToken, { room_key: roomKey, client: "phone" }), () => superseded());
    if (!minted || superseded()) return;
    const { url, token } = minted;
    await dictationDone;
    if (superseded()) return;
    if (!opts.callKitManaged) {
      const lk = getLivekit();
      if (lk?.AudioSession?.configureAudio) {
        await lk.AudioSession.configureAudio({
          android: lk.AndroidAudioTypePresets
            ? { audioTypeOptions: lk.AndroidAudioTypePresets.communication }
            : undefined,
          ios: { defaultOutput: snap.speakerOn ? "speaker" : "earpiece" },
        } as any).catch(() => {});
      }
      await audioSession()!.startAudioSession();
      if (superseded()) return;
    }
    callKitOwnsAudio = !!opts.callKitManaged;

    const r = new Room({
      adaptiveStream: { pixelDensity: "screen" },
      dynacast: true,
      audioCaptureDefaults: MOBILE_AUDIO_CAPTURE,
      publishDefaults: MOBILE_AUDIO_PUBLISH,
    });
    room = r;
    currentRoomKey = roomKey;
    // Emoji reactions ride the room's data channel (callReactionStore).
    bindCallReactions(r);

    r.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
      emit({ speaking: speakers.map((s) => s.identity) });
    });
    r.on(RoomEvent.ParticipantConnected, rebuildParticipants);
    r.on(RoomEvent.ParticipantDisconnected, rebuildParticipants);
    r.on(RoomEvent.TrackSubscribed, rebuildParticipants);
    r.on(RoomEvent.TrackUnsubscribed, rebuildParticipants);
    r.on(RoomEvent.TrackUnpublished, rebuildParticipants);
    r.on(RoomEvent.TrackMuted, rebuildParticipants);
    r.on(RoomEvent.TrackUnmuted, rebuildParticipants);
    r.on(RoomEvent.LocalTrackPublished, rebuildParticipants);
    r.on(RoomEvent.LocalTrackUnpublished, rebuildParticipants);
    r.on(RoomEvent.Disconnected, () => {
      if (wasUp && snap.roomKey === roomKey) void leaveCall({ hangup: false });
    });
    r.on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
      if (snap.roomKey !== roomKey) return;
      if (state === ConnectionState.Connected) {
        if (snap.phase !== "connected" || snap.reconnecting) emit({ phase: "connected", reconnecting: false });
      } else if (state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting) {
        emit({ reconnecting: true });
      }
    });

    await untilConnected(() => r.connect(url, token), () => superseded(r));
    if (superseded(r)) return;
    wasUp = true;
    // Speaker is the phone default when holding the device with no headset;
    // `explicit: false` uses `defaultToSpeaker` instead of `force_speaker` so
    // connected AirPods/Bluetooth headsets keep the call rather than being
    // overridden onto the phone's speaker.
    void applyAudioRoute(snap.speakerOn, { explicit: false });
    // The shoulder-tap contract: join silent, one tap to speak.
    await r.localParticipant.setMicrophoneEnabled(!snap.muted, undefined, MOBILE_AUDIO_PUBLISH);
    if (superseded(r)) return;
    emit({ phase: "connected" });
    startHeartbeat(roomKey);
    rebuildParticipants();
  } catch (err: any) {
    if (gen !== callGen) return;
    const tornGen = await teardownMedia();
    // A newer join entered during the teardown awaits: the error belongs to a
    // dead attempt — do not paint it over the new call's state.
    if (tornGen === callGen) {
      emit({
        phase: "error",
        error:
          err?.message?.includes("permission") || err?.name === "NotAllowedError"
            ? "Microphone access is off — allow it in Settings › Codecast"
            : isConnectionLoss(err)
              ? "Could not reach the huddle"
              : humanizeConvexError(err, "Could not join the huddle").slice(0, 160),
      });
      // Without CallKit: it ends its call when a join fails, so on a second
      // try nobody else starts the audio session.
      rememberFailedAsk(roomKey, () => joinCall(roomKey, { ...opts, callKitManaged: false }));
    }
    convex.mutation(api.calls.leaveRoom, { room_key: roomKey }).catch(() => {});
  } finally {
    clearTimeout(stall);
  }
}

/** Try again on a join or a start that failed: the same request, repeated. */
export const retryJoin = (roomKey: string) => repeatFailedAsk(roomKey, () => joinCall(roomKey));

/** A leave is a hang-up (the person pressed End) unless `hangup: false`
 *  says the call fell away under them: the server stops a recording the
 *  moment the last teammate hangs up, and gives a fall-away the time to come
 *  back (calls.leaveRoom). */
// What must finish before the seat is given up: the phone scribe's last line
// (phoneScribe registers it), since leaving the room ends its record.
let beforeLeave: (() => Promise<void>) | null = null;
export function setBeforeLeave(fn: (() => Promise<void>) | null): void {
  beforeLeave = fn;
}

export async function leaveCall(opts?: { hangup?: boolean }): Promise<void> {
  const hangup = opts?.hangup !== false;
  const roomKey = currentRoomKey ?? snap.roomKey;
  // Local-first: the UI shows "left" NOW. Emitting after the awaited teardown
  // stomped a join that started during the ~1s disconnect window (idle over
  // its 'connecting', roomKey null under its 'connected' — dead heartbeat,
  // lease swept mid-call).
  emit({ ...IDLE });
  await teardownMedia();
  await beforeLeave?.().catch(() => {});
  if (roomKey) {
    await convex.mutation(api.calls.leaveRoom, { room_key: roomKey, ...(hangup ? { hangup: true } : {}) }).catch(() => {});
  }
}

function pushFlags() {
  if (!snap.roomKey) return;
  convex
    .mutation(api.calls.heartbeat, {
      room_key: snap.roomKey,
      muted: snap.muted,
      camera: snap.cameraOn,
      sharing: false,
      languages: localTranscribeLanguages(),
    })
    .catch(() => {});
}

export async function setMuted(muted: boolean): Promise<void> {
  emit({ muted, pending: room && !muted ? "mic" : null });
  if (room) {
    try {
      await room.localParticipant.setMicrophoneEnabled(!muted, undefined, MOBILE_AUDIO_PUBLISH);
      emit({ pending: null });
    } catch (err: any) {
      emit({ muted: true, pending: null, error: "Microphone access is off — allow it in Settings › Codecast" });
      return;
    }
  }
  pushFlags();
}

export async function setCamera(on: boolean): Promise<void> {
  emit({ cameraOn: on, pending: room && on ? "camera" : null });
  if (room) {
    try {
      const pub = await room.localParticipant.setCameraEnabled(on, {
        facingMode: snap.frontCamera ? "user" : "environment",
      });
      const live = on ? !!pub?.track : false;
      emit({ cameraOn: live, pending: null });
      if (on && !live) emit({ error: "Camera access is off — allow it in Settings › Codecast" });
    } catch {
      emit({ cameraOn: false, pending: null, error: "Camera access is off — allow it in Settings › Codecast" });
      return;
    }
    rebuildParticipants();
  }
  pushFlags();
}

export async function flipCamera(): Promise<void> {
  const next = !snap.frontCamera;
  emit({ frontCamera: next });
  if (!room || !snap.cameraOn) return;
  // livekit-react-native camera tracks restart with new constraints.
  const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
  const track: any = pub?.track;
  if (track?.restartTrack) {
    try {
      await track.restartTrack({ facingMode: next ? "user" : "environment" });
    } catch {}
  }
}

// Route the LIVE session: `voiceChat` enables iOS's full hardware VoiceProcessingIO
// (AEC + AGC + speech noise suppression), without `mixWithOthers` (which weakens
// voice-processing exclusivity) or `allowBluetoothA2DP` (which splits A2DP output
// from HFP input). On initial join (`explicit: false`), `defaultToSpeaker` sends
// sound to the speaker ONLY when no Bluetooth/wired headset is connected; an
// explicit tap on the Speaker toggle (`explicit: true`) forces the built-in speaker.
async function applyAudioRoute(speakerOn: boolean, opts?: { explicit?: boolean }): Promise<void> {
  const AudioSession = audioSession();
  if (!AudioSession) return;
  try {
    await AudioSession.setAppleAudioConfiguration({
      audioCategory: "playAndRecord",
      audioCategoryOptions: speakerOn
        ? ["allowBluetooth", "allowAirPlay", "defaultToSpeaker"]
        : ["allowBluetooth", "allowAirPlay"],
      audioMode: "voiceChat",
    } as any);
    await AudioSession.selectAudioOutput(speakerOn && opts?.explicit ? "force_speaker" : "default");
  } catch {}
}

export async function setSpeaker(on: boolean): Promise<void> {
  emit({ speakerOn: on });
  if (snap.phase === "connected" || snap.phase === "connecting") {
    await applyAudioRoute(on, { explicit: true });
  }
}

// ── ringing (same shapes as web) ──────────────────────────────────────────

// Ring people into a room, joining it yourself first. The caller's mic goes
// LIVE — tapping "huddle at someone" is the intent to talk (joining an
// existing room stays muted, the shoulder-tap contract).
export async function startHuddle(opts: { roomKey: string; toUserIds: string[]; anchorTitle?: string; ringChannel?: boolean }) {
  await joinCall(opts.roomKey, { muted: false });
  const { phase } = getCallSnapshot();
  if (phase === "error") rememberFailedAsk(opts.roomKey, () => startHuddle(opts));
  if (phase !== "connected") return;
  await ringInto(opts.roomKey, opts.toUserIds, opts.anchorTitle, { ringChannel: opts.ringChannel });
}

// Ring people into a room you are already in ("add people"); the ring is
// their grant to a room they are not otherwise a member of. A refused ring
// must not leave the caller sitting in silence believing phones are ringing:
// the error lands in the call snapshot, which the call screen shows.
export async function ringInto(roomKey: string, toUserIds: string[], anchorTitle?: string, opts?: { ringChannel?: boolean }) {
  if (toUserIds.length === 0 && !opts?.ringChannel) return;
  try {
    await convex.mutation(api.calls.invite, {
      room_key: roomKey,
      to_users: toUserIds as any,
      anchor_title: anchorTitle,
      ring_channel: opts?.ringChannel,
    });
  } catch (err: any) {
    if (getCallSnapshot().roomKey === roomKey) {
      emit({ error: humanizeConvexError(err, "Could not ring them").slice(0, 160) });
    }
  }
}

// May we still enter this room, and is anyone actually in it? Occupancy
// answers both at once: getRoomOccupancy returns a key only for a room the
// caller may join, and only while someone live is in it.
async function roomStillLive(roomKey: string): Promise<boolean> {
  const live = await convex
    .query(api.calls.getRoomOccupancy, { room_keys: [roomKey] })
    .catch(() => null);
  return !!(live as any)?.[roomKey]?.length;
}

export async function acceptInvite(inviteId: string, roomKey: string, opts: JoinOpts = {}, again = false): Promise<void> {
  // Accepting while in ANOTHER live call must not destroy that call on
  // failure: remember it, and restore it if the ring turns out expired — an
  // error banner over a still-flowing call would also kill its heartbeat
  // (the closure gates on snap.roomKey).
  const prior = snap;
  const switching =
    prior.roomKey !== roomKey &&
    (prior.phase === "connected" || prior.phase === "connecting");
  // CallKit ends its call when a join fails (see joinCall's own retry).
  const retryOpts = { ...opts, callKitManaged: false };
  forgetFailedAsk();
  emit({ phase: "connecting", roomKey, error: null, stalled: false });
  try {
    const res = await convex.mutation(api.calls.respondInvite, {
      invite_id: inviteId as any,
      accept: true,
    });
    // A ring always outlives its invite. CallKit counts its 45s from when the
    // push LANDS; the invite counts the same 45s from when the server wrote
    // it, so the last seconds of every ring answer an invite that is already
    // expired. Failing there is wrong twice over: the phone was still ringing,
    // and the caller is usually still sitting in the room waiting. So a late
    // answer joins anyway when the call is genuinely still going — which is
    // what answering a phone means. Only a call nobody is in ends the attempt.
    // Asked too when the answer is repeated after a failed join: the invite
    // reads accepted by then, whether or not the caller waited.
    if ((res?.expired || again) && !(await roomStillLive(res?.room_key ?? roomKey))) {
      if (switching) emit({ ...prior });
      else emit({ phase: "error", error: CALL_OVER });
      return;
    }
    // Release the old seat immediately — joinCall tears down its media, but
    // only leaveRoom frees the lease before the 45s sweep.
    if (switching && prior.roomKey) {
      convex.mutation(api.calls.leaveRoom, { room_key: prior.roomKey }).catch(() => {});
    }
    // Join the room the server ACCEPTED — a re-ring can move an invite. An
    // expired ring names no room, so fall back to the one we were rung into.
    const answered = res?.room_key ?? roomKey;
    await joinCall(answered, opts);
    if (snap.phase === "error") rememberFailedAsk(answered, () => acceptInvite(inviteId, answered, retryOpts, true));
  } catch (err: any) {
    if (switching) return emit({ ...prior });
    emit({ phase: "error", error: humanizeConvexError(err, "Could not join").slice(0, 160) });
    rememberFailedAsk(roomKey, () => acceptInvite(inviteId, roomKey, retryOpts, true));
  }
}

export async function declineInvite(inviteId: string): Promise<void> {
  await convex
    .mutation(api.calls.respondInvite, { invite_id: inviteId as any, accept: false })
    .catch(() => {});
}

// Dev-only harness hooks, mirroring web's __callManager: the simulator e2e
// drives the app over the Hermes inspector, and a dynamic import there would
// be a second module instance with empty state.
if (__DEV__) {
  (global as any).__call = {
    joinCall,
    leaveCall,
    setMuted,
    setCamera,
    flipCamera,
    setSpeaker,
    startHuddle,
    acceptInvite,
    declineInvite,
    snapshot: getCallSnapshot,
    room: getRoom,
    // Paint a call with no room behind it: the store shots mode
    // (lib/storeShots) stages the huddle screen this way.
    stage: (patch: Partial<CallSnapshot>) => emit(patch),
  };
}
