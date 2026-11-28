import { isMediaDenial, mediaFailureReason, participantTiles, type ParticipantTile } from "./callMedia";
import { teamMembersOf } from "../activeTeam";
export { mediaFailureReason, listDevices, grantDeviceNames, type ParticipantTile } from "./callMedia";
export { getMicLevel, subscribeMicLevel } from "./localMicLevel";
// The media plane's one owner. Exactly one LiveKit Room lives here (module
// singleton, never in React state, never in the store); components render
// from the store's ephemeral `call` slice and call these methods. Convex
// stays the control plane: join/leave/heartbeat/invite go through calls.ts,
// and the access token is minted server-side after the same authorization.
//
// Media tracks are NOT store state (a MediaStreamTrack in a mutative draft is
// a bug factory): they live in a Map here, exposed to React through the
// subscribe/snapshot pair at the bottom (useSyncExternalStore, the chatLive
// pattern).
import {
  ConnectionState,
  DisconnectReason,
  Participant,
  RemoteParticipant,
  RemoteTrack,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";
import { api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { mutateOnUnload } from "../keepaliveMutation";
import { memberDisplayName } from "../liveEntities";
import { RING_STUB, RING_STUB_MS, isRingStub, ringStubId, settleRingIn, unsettleRingIn, type RingStub } from "./ringStubs";
import { getScribeStatus, startScribe, stopScribe } from "./transcription";
import type { ScribeRoute } from "./scribeEngine";
import { chosenDevice, readJoinPrefs, rememberCamera, rememberDevice, rememberMic, rememberNoiseCancellation } from "./joinPrefs";
import { DEVICE_KINDS, knownDevices, onDevicesChanged, refreshDevices, trackOnDevice, type DeviceKind } from "./deviceRank";
import { switchRecorderMic } from "./recorder";
import {
  AUDIO_PUBLISH_DEFAULTS,
  huddleRoomOptions,
  MIC_PUBLISH_OPTIONS,
  micConstraints,
  SCREEN_SHARE_CAPTURE,
  SCREEN_SHARE_PUBLISH,
} from "./livekitMedia";
import { syncRoomNoiseCancellation } from "./krispFilter";
import { getRoomAudioStats, type RoomAudioDiagnostics } from "./audioDiagnostics";
import { bindPrewarmAudio, bindPrewarmConvex, releasePrewarm, takePrewarmedRoom, warmRoomPublishesMic } from "./roomPrewarm";
import { CALL_HEARTBEAT_MS, humanizeConvexError, localTranscribeLanguages, seatAnswersRing } from "@codecast/shared/contracts";
import { finishDictationEverywhere } from "../dictation/crossWindow";
import {
  hasCallPanel,
  isCallPanelWindow,
  isElectron,
  sendVoiceCommand,
  showCallPanel,
  voiceHostElsewhere,
} from "../desktop";
import { shouldRejoinAfterDisconnect, shouldYieldCallOnDisconnect } from "./callHandoff";
import { track as trackEvent } from "../analytics";
import { bindCallCursors } from "./callCursors";
import { arriving, unheardAfter, voiceFault, type VoiceFault } from "./audioHealth";
import { announceScreenShare } from "./shareBanner";
import { focusExistingHuddle, huddleInOtherWindow } from "./huddleWindow";
import { getMicLevel, startLevelMeter, stopLevelMeter } from "./localMicLevel";
import { peekOsPermissions, permissionHint, refreshOsPermissions } from "../osPermissions";
import {
  soundCallJoin,
  soundCallLeave,
} from "../sounds";
type ConvexHandle = {
  mutation: (fn: any, args: any) => Promise<any>;
  action: (fn: any, args: any) => Promise<any>;
  // One-shot reads: answering a ring that just expired has to ask whether the
  // call is still going before it gives up (see roomStillLive).
  query: (fn: any, args: any) => Promise<any>;
};
let convex: ConvexHandle | null = null;
let room: Room | null = null;
let currentRoomKey: string | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
// Generation counter for join/leave interleaving: every joinCall bumps it and
// captures its own generation; leaveCall/teardown bump it too. A continuation
// that resumes after an await and finds the world moved on (another join, a
// leave) must abandon its work instead of writing last-writer-wins state over
// the newer call. Without this, join A → join B while A awaits connects TWO
// SFU rooms and leaks A's live mic.
let callGen = 0;
// The room a PERSON joined on purpose (JoinOpts.intent), if any. Auto-scribe
// reads it: a walkie's background seat never transcribes.
let deliberateRoomKey: string | null = null;
let audioHost: HTMLElement | null = null;
// Each voice's element, with the RemoteTrack it was made for: LiveKit makes a
// new track object for every subscription, and an element bound to the old
// one plays nothing (lib/calls/audioHealth).
const audioEls = new Map<string, { el: HTMLMediaElement; track: RemoteTrack }>();

// React binds the live Convex client here (useCallSync); everything below
// no-ops politely until it has.
export function bindConvex(client: ConvexHandle) {
  convex = client;
  // The prewarm holds its own Room and mints its own token, so it needs the
  // same client — bound here rather than by a second call site, because a
  // prewarm that silently never runs is exactly the kind of thing nobody
  // notices until a join is slow again.
  bindPrewarmConvex(client);
  // The prewarm plays what it hears through THIS module's audio elements —
  // one map, one host, one idempotent attach — so a room adopted mid-voice
  // does not end up with two elements for one person.
  bindPrewarmAudio({ attach: attachAudio, detach: detachAudio });
}

// THE WALKIE'S SIDE OF A DELIBERATE JOIN.
//
// A burst and a call are the same room; what separates them is whether a
// person decided to be in it. The walkie engine holds that decision (its live
// room's mode) and a clock that hands a burst's seat back when nothing is
// happening in it — and that clock will hang up a huddle if the join that
// made the room a huddle never reached the engine. It did not reach it from
// an answered ring, or from the caller's own "ring them" off the walkie key:
// only the strip's Join live told the walkie, so a ring answered into a room
// somebody was auto-listening in was hung up by the listener's own seat clock
// seconds later, and the far side followed when the room emptied.
//
// So every deliberate join passes through this seam. The engine answers
// whether it holds the room — and if it does, the room is a call from this
// instant (the clock stops) and the seat is stamped for the far side. The
// engine imports this module, so it binds itself here rather than being
// imported.
let walkieUpgrade: ((roomKey: string) => boolean) | null = null;
export function bindWalkieUpgrade(fn: (roomKey: string) => boolean): void {
  walkieUpgrade = fn;
}

function setCall(patch: Parameters<ReturnType<typeof useInboxStore.getState>["setCallState"]>[0]) {
  useInboxStore.getState().setCallState(patch);
}

function ensureAudioHost(): HTMLElement {
  if (!audioHost) {
    audioHost = document.createElement("div");
    audioHost.style.display = "none";
    audioHost.dataset.role = "huddle-audio";
    document.body.appendChild(audioHost);
  }
  return audioHost;
}

let tilesSnapshot: ParticipantTile[] = [];
const tileSubscribers = new Set<() => void>();

export function subscribeCallTiles(cb: () => void): () => void {
  tileSubscribers.add(cb);
  return () => tileSubscribers.delete(cb);
}
export function getCallTiles(): ParticipantTile[] {
  return tilesSnapshot;
}

// Dev console seam (like window.__inboxStore): swap in fake tiles so the
// stage can be designed with N "videos" on screen without N cameras. A fake
// tile's `track` only needs attach/detach — set `el.srcObject` to a canvas
// stream. Pass null to go back to the real room's tiles.
if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
  (window as any).__setCallTiles = (fake: ParticipantTile[] | null) => {
    tilesOverride = fake;
    rebuildTiles();
  };
}
let tilesOverride: ParticipantTile[] | null = null;

function rebuildTiles() {
  const next: ParticipantTile[] = room ? participantTiles(room) : [];
  tilesSnapshot = tilesOverride ?? next;
  for (const cb of tileSubscribers) cb();
}

// ── lifecycle ─────────────────────────────────────────────────────────────

// The room whose seat THIS client stamped as a walkie join. The stamp lives on
// the server row, and the server sweeps that row when a heartbeat misses the
// lease (a laptop asleep past 45s while livekit-client quietly reconnects).
// The recovery join below re-takes the seat, and a re-taken seat without the
// stamp reads to every third party as a burst that ended: the far side's
// surface drops from the call back to the strip. So the stamp is remembered
// here for the life of the seat and re-sent with every re-take.
let walkieJoinedSeat: string | null = null;

async function controlJoin(roomKey: string, opts?: { walkieJoin?: boolean; private?: boolean; intent?: JoinOpts["intent"] }) {
  if (!convex) throw new Error("calls not bound yet");
  if (opts?.walkieJoin) walkieJoinedSeat = roomKey;
  // Taking the seat answers any ring into this room (calls.answerRingsInto),
  // so the card, the toast and the sound stop now, not a round trip later.
  if (seatAnswersRing(roomKey, { deliberate: opts?.intent === "deliberate", walkieJoin: opts?.walkieJoin })) stopRingsInto(roomKey);
  await convex.mutation(api.calls.joinRoom, {
    room_key: roomKey,
    muted: useInboxStore.getState().call.muted,
    languages: localTranscribeLanguages(),
    // Only ever true, never false: the stamp says a conversation started here
    // and nothing takes that back but leaving.
    ...(opts?.walkieJoin || walkieJoinedSeat === roomKey ? { walkie_join: true } : {}),
    // Either choice is sent when one was made: absent lets the server pick
    // the room's default (private for a people room).
    ...(opts?.private !== undefined ? { private: opts.private } : {}),
    ...(opts?.intent === "deliberate" ? { deliberate: true } : {}),
  });
}

/** One beat of the seat lease: refresh the row, and re-take it when the
 *  server has swept it. Exported for the seam tests; the app reaches it only
 *  through the interval `startHeartbeat` arms. */
export async function heartbeatOnce(roomKey: string): Promise<void> {
  const { call } = useInboxStore.getState();
  if (!convex || call.roomKey !== roomKey) return;
  let res: any;
  try {
    res = await convex.mutation(api.calls.heartbeat, {
      room_key: roomKey,
      muted: call.muted,
      camera: call.camera,
      sharing: call.sharing,
      languages: localTranscribeLanguages(),
    });
  } catch {
    return;
  }
  // ok:false = the server lease-swept our row (laptop slept >45s while
  // livekit-client quietly reconnected the media). Re-take the seat so
  // occupancy matches the audible truth; if authorization now fails
  // (removed from team, session privatized), fall out of the call
  // entirely rather than haunting it. The re-take carries the walkie
  // stamp the swept row had (`walkieJoinedSeat`), so a conversation that
  // survived the sleep is still a conversation to everyone watching.
  const cur = useInboxStore.getState().call;
  // hungUp: the person pressed End on another device. Leave with them.
  if (res?.hungUp && cur.roomKey === roomKey) return leaveCall(roomKey);
  if (res?.ok === false && cur.roomKey === roomKey && cur.phase === "connected") {
    await controlJoin(roomKey).catch(() => void leaveCall(undefined, { hangup: false }));
  }
}

function startHeartbeat(roomKey: string) {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => void heartbeatOnce(roomKey), CALL_HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function attachAudio(track: RemoteTrack, participantId: string) {
  if (track.kind !== Track.Kind.Audio) return;
  const key = `${participantId}:${track.sid}`;
  const held = audioEls.get(key);
  // Idempotent for the SAME track: the prewarm sweep below and the
  // TrackSubscribed listener can both reach it, and a second element would
  // play the voice twice. A different track object under the same sid is a
  // resubscription, and the old element is bound to a track that no longer
  // carries anything: replace it, or the voice stays silent here while
  // everybody else hears it.
  if (held?.track === track) return;
  if (held) dropAudioEl(key, held);
  const el = track.attach();
  el.dataset.participant = participantId;
  ensureAudioHost().appendChild(el);
  audioEls.set(key, { el, track });
}

function dropAudioEl(key: string, held: { el: HTMLMediaElement; track: RemoteTrack }) {
  try {
    held.track.detach(held.el);
  } catch {}
  held.el.remove();
  audioEls.delete(key);
}

function detachAudio(track: RemoteTrack, participantId: string) {
  const key = `${participantId}:${track.sid}`;
  const held = audioEls.get(key);
  // Only this track's element: a stale unsubscribe for a track already
  // replaced must not take down the element playing its successor.
  if (held && held.track !== track) return;
  track.detach().forEach((e) => e.remove());
  if (held) dropAudioEl(key, held);
}

/** Is this LiveKit identity (a user id, per `mintAccessToken`) a live seat in
 *  the room's occupancy as the store holds it? Prewarm rows never reach the
 *  store: `getRoomOccupancy` projects `liveMembers`, which drops them. */
function seatedInRoom(roomKey: string, identity: string): boolean {
  const rows = useInboxStore.getState().callOccupancy?.[roomKey] ?? [];
  return rows.some((m: any) => String(m?.user_id ?? "") === identity);
}

// Participants connected ahead of their seat row, owed a join chime when it
// lands. Cleared with the media: a seat that never came is no arrival.
const joinChimePending = new Set<string>();
let seatSoundWatch: (() => void) | null = null;

function watchSeatSounds(roomKey: string) {
  if (seatSoundWatch) return;
  seatSoundWatch = useInboxStore.subscribe((st: any, prev: any) => {
    if (st.callOccupancy?.[roomKey] === prev.callOccupancy?.[roomKey]) return;
    for (const identity of [...joinChimePending]) {
      if (!seatedInRoom(roomKey, identity)) continue;
      joinChimePending.delete(identity);
      soundCallJoin();
    }
    if (joinChimePending.size === 0) stopSeatSoundWatch();
  });
}

function stopSeatSoundWatch() {
  seatSoundWatch?.();
  seatSoundWatch = null;
  joinChimePending.clear();
}

function teardownMedia() {
  stopHeartbeat();
  stopSeatSoundWatch();
  stopLevelMeter();
  stopAudioWatch();
  for (const { el } of audioEls.values()) el.remove();
  audioEls.clear();
  setCall({ audioBlocked: false, unheard: [] });
  if (room) {
    room.removeAllListeners();
    void room.disconnect();
    room = null;
  }
  currentRoomKey = null;
  rebuildTiles();
}

// Join a room end-to-end: control-plane row, token, SFU connect, mic publish.
// The store paints "connecting" synchronously; every await settles after.
//
// `micTrack` is the one seam in the media plane's ownership, and it is a
// handover: the caller has ALREADY acquired a microphone and is already reading
// it (the walkie records and transcribes from t=0, long before this join can
// land), so opening a second one here would put two mics on one person. Given a
// track, this publishes THAT track under the microphone source and owns it from
// then on — mute, the level meter and teardown all work on the publication
// exactly as if the track had been made here, and disconnecting stops it like
// any other. A caller that still needs its own copy hands over `track.clone()`,
// which shares the one capture without sharing its lifetime.
//
// `intent` is the other seam, and it is a question about the PERSON rather than
// the media: did somebody press something to be here?
//
//   DELIBERATE — a join button, an answered ring, "Join live" on a burst. The
//   microphone opens and the camera comes back the way they left it. This is
//   the founder's rule, and it is a rule rather than a default: "mics are never
//   muted by default on a deliberate join".
//   LISTEN — the walkie taking a seat so a teammate's burst can play. Nobody
//   pressed anything, so a microphone that will not open is not a failure to
//   report: the seat still hears the room, which is what it was taken for.
//   BACKGROUND (the absent default) — a window handing the call to another
//   window of its own. These carry their own mute state, so this path never
//   writes one; the server's muted default stands behind them.
export type JoinOpts = {
  micTrack?: MediaStreamTrack;
  intent?: "deliberate" | "listen";
  /** Stamp the seat as "stepped into a burst on purpose" (schema:
   *  call_members.walkie_joined_at). It is what upgrades both sides' surfaces
   *  from the walkie strip to the call. */
  walkieJoin?: boolean;
  /** Internal: the same room again, after the media dropped (rejoinDroppedCall).
   *  The seat, its stamps, the phase and the mute all carry through, and a
   *  failure is handed back to the retry loop instead of ending the call. */
  rejoin?: boolean;
  /** Start the huddle private (calls.joinRoom `private`): locked, unlisted to
   *  the team, its record kept to the people in it. Only a join that opens an
   *  empty room starts a huddle, so it means nothing anywhere else. */
  private?: boolean;
};

/**
 * OPEN THE MICROPHONE FOR A SEAT, OR TAKE THE SEAT WITHOUT ONE.
 *
 * A denied microphone is not a failed join, and treating it as one was the bug
 * this replaced: the walkie's auto-listen joins unmuted, so on a browser where
 * the person had refused the microphone the publish threw, the join's catch
 * tore the room down and freed the seat — and the receiver's strip went on
 * saying "Riley is talking" over a silence with no room behind it. The one
 * thing the person wanted, to hear their teammate, was the one thing the
 * failure took away.
 *
 * So the mic is the part of a join that is allowed to fail. What is left is a
 * seat that subscribes and publishes nothing, and `micDenied` says so — it
 * implies `muted`, and it is what lets a surface tell a person who chose
 * silence from one who has no choice.
 *
 * `listen` is the difference between the two callers. A person who pressed
 * Join live asked to talk and is owed the sentence, so the failure is written
 * to `call.error` and the dock shows it. A background listen asked for
 * nothing; a red notice over a burst that is playing perfectly well would be
 * the surface inventing a problem, and the strip says the true thing in its
 * own words instead.
 */
export async function openMicForJoin(
  participant: {
    setMicrophoneEnabled: (on: boolean, captureOptions?: any, publishOptions?: any) => Promise<unknown>;
  },
  opts: { intent?: JoinOpts["intent"] },
): Promise<void> {
  // A LISTEN PUBLISHES NOTHING. A walkie is one way: the person talking is
  // seen and heard, and hears nobody back until the listener steps in on
  // purpose (Join live), which is the moment the microphone opens. Every other
  // join publishes in whatever mute state the person is already in. The rule
  // lives here rather than at the call site so that the store write below is
  // the only thing that ever claims an open microphone.
  const listen = opts.intent === "listen";
  if (listen) {
    setCall({ muted: true });
    return;
  }
  const muted = useInboxStore.getState().call.muted;
  try {
    await participant.setMicrophoneEnabled(!muted, undefined, AUDIO_PUBLISH_DEFAULTS);
    // THE CLAIM FOLLOWS THE PUBLICATION AND NEVER PRECEDES IT. Writing
    // `muted: false` before the join — which is what the walkie's auto-listen
    // used to do — made the store's mute an intention rather than a fact, and
    // the gap between the SFU connecting and the device refusing is real: two
    // seconds, measured in a headless browser with the microphone denied. The
    // strip spent them saying "your mic is open, Riley can hear you" to a
    // person who had no microphone at all.
    if (!muted) setCall({ muted: false });
  } catch (err: any) {
    setCall({
      muted: true,
      micDenied: true,
      ...(listen ? {} : { error: await mediaFailureReason("microphone", err), errorFix: "microphone" as const }),
    });
  }
}

/**
 * A deliberate join into a room this window is ALREADY sitting in.
 *
 * Auto-listen means the receiver is seated and connected before they decide
 * anything, so "Join live" cannot go through the join path — there is nothing
 * left to join. Everything else the gesture means still applies, in the order
 * the join path uses: the mute state is written first so `controlJoin` records
 * it, then the seat is stamped, then the camera, which publishes a track and
 * therefore has to come last.
 */
async function applyDeliberateJoin(roomKey: string, opts: JoinOpts): Promise<void> {
  // The prefs are APPLIED here, not chosen, so they are not re-remembered.
  await setMuted(!readJoinPrefs().micOn, { remember: false });
  await controlJoin(roomKey, opts).catch(() => {});
  if (readJoinPrefs().cameraOn && !useInboxStore.getState().call.camera) {
    await setCamera(true);
  }
}
export async function joinCall(roomKey: string, opts?: JoinOpts): Promise<void> {
  // The call takes the microphone: a recording in a text box keeps its words
  // and stops listening now (its track stops at once; the words land later).
  void finishDictationEverywhere();
  // ONE MICROPHONE. On a desktop with a voice host, no other window ever
  // joins a room: the join is sent there, where the walkie's ear already sits
  // and where the call will live whatever shape it takes. That is what makes
  // "a burst becoming a call" a resize rather than a second window joining
  // and evicting the first. A track in hand is the walkie's own clone and
  // never crosses a window; it cannot reach here from a remote anyway.
  if (voiceHostElsewhere() && !opts?.micTrack) {
    const { micTrack: _t, ...rest } = opts ?? {};
    if (await seatViaHost("joinCall", [roomKey, rest])) return;
  }
  return joinCallHere(roomKey, opts);
}

/** Send a join to the voice host. A room this window warmed cannot cross to
 *  the host, and left connected it holds our identity in the very room the
 *  host is about to join, so it is let go first. */
function seatViaHost(command: "joinCall" | "startHuddle" | "acceptInvite", args: unknown[]): Promise<boolean> {
  releasePrewarm();
  return sendVoiceCommand(command, args);
}

async function joinCallHere(roomKey: string, opts?: JoinOpts): Promise<void> {
  if (opts?.intent === "deliberate" && huddleInOtherWindow() && await focusExistingHuddle()) return;
  if (!convex) return;
  // A person stepping into a room the walkie holds IS the upgrade, whichever
  // button they pressed to do it (bindWalkieUpgrade). Decided before either
  // path below, so the engine's clock is stopped before any await.
  if (opts?.intent === "deliberate" && !opts.walkieJoin && walkieUpgrade?.(roomKey)) {
    opts = { ...opts, walkieJoin: true };
  }
  const prior = useInboxStore.getState().call;
  // Already in (or genuinely joining) this room: idempotent. "connecting" only
  // counts when a Room object exists AND belongs to this key — accepting a
  // ring while connected elsewhere paints {connecting, roomKey:B} while
  // `room` is still call A's Room; without the currentRoomKey check this
  // guard would return and wedge "connecting…" forever.
  if (
    prior.roomKey === roomKey &&
    currentRoomKey === roomKey &&
    (prior.phase === "connected" || (prior.phase === "connecting" && room))
  ) {
    // Idempotent as a JOIN, and still meaningful as an INTENT. Stepping into a
    // burst you are already auto-listening to has exactly this shape — the
    // seat is taken and the room is connected — and everything the gesture
    // means is still ahead of it: open the mic, restore the camera, and tell
    // the room that a person walked in on purpose.
    if (opts?.intent === "deliberate") {
      deliberateRoomKey = roomKey;
      await applyDeliberateJoin(roomKey, opts);
    }
    return;
  }
  const rejoin = !!opts?.rejoin;
  if (!rejoin) {
    deliberateRoomKey = opts?.intent === "deliberate" ? roomKey : null;
    // A fresh seat starts unstamped; `controlJoin` records the stamp if this
    // join carries one.
    walkieJoinedSeat = null;
  }
  // A deliberate join starts the way the person's last call ended: mic on
  // unless they muted once and never unmuted (lib/calls/joinPrefs).
  if (opts?.intent === "deliberate") setCall({ muted: !readJoinPrefs().micOn });
  if (room) teardownMedia();
  const gen = ++callGen;
  // Abandon this continuation if a newer join/leave superseded it; disconnect
  // any Room THIS invocation created rather than touching the module singleton
  // (which by then belongs to the newer call).
  const superseded = (r?: Room) => {
    if (gen === callGen) return false;
    if (r && r !== room) void r.disconnect();
    return true;
  };
  // A rejoin is still the call: the phase stays "connected" and the
  // `reconnecting` flag is what the surfaces show meanwhile.
  setCall({
    ...(rejoin ? {} : { phase: "connecting" as const }),
    roomKey,
    error: null, errorFix: null,
    micDenied: false,
    speaking: [],
    camera: false,
    sharing: false,
  });
  // THE CONNECTION MAY ALREADY EXIST. Opening a DM or resting on a face holds
  // a silent one open for that room (roomPrewarm), and this is where it is
  // spent: a warm room has already paid for the token and the SFU handshake,
  // which together are the seconds between pressing a key and being audible.
  //
  // Asked on EVERY join and before any await, hit or miss, because the other
  // half of the call is standing the prewarm down: `mintAccessToken` signs the
  // identity as the user id, so a prewarm still connecting when this join lands
  // would evict it from the SFU as a duplicate identity.
  const warm = takePrewarmedRoom(roomKey);
  let r: Room | undefined = warm ?? undefined;
  try {
    // THE SEAT ROW DOES NOT GATE THE VOICE.
    //
    // Both halves of a join are authorized by the SAME rule — `mintAccessToken`
    // runs `authorizeRoom` exactly as `joinRoom` does, and a warm room's token
    // was minted through it too — so this row is bookkeeping: who the dock
    // draws, who "X hears you" counts. Awaiting it here spent a whole
    // control-plane round trip before the handshake, which on the rig was most
    // of what remained between a press and the far side hearing it once both
    // rooms were warm.
    //
    // Still awaited, below, before the call is declared connected: a refusal
    // tears the media down a beat later rather than never.
    let seatError: unknown = null;
    const seated = controlJoin(roomKey, opts).catch((e) => {
      seatError = e;
    });
    if (superseded(r)) return;
    const conn = warm
      ? null
      : await convex.action(api.calls.mintAccessToken, { room_key: roomKey });
    if (superseded(r)) return;
    // THE DEVICES THE PERSON LAST CHOSE, on every join, not only deliberate
    // ones: which microphone is a fact about their desk, and a burst arriving
    // on the laptop's built-in mic when they have a headset on is the same bug
    // as a call doing it. Whether the mic is OPEN is the separate question,
    // and that one is the intent's business, below.
    //
    // A warm room was built with these same prefs and `takePrewarmedRoom`
    // refuses to hand one over whose microphone the person has changed since,
    // so the rule holds across the seam rather than being skipped at it.
    const prefs = readJoinPrefs();
    r = warm ?? new Room(huddleRoomOptions(prefs));
    room = r;
    currentRoomKey = roomKey;
    const self = r;

    r.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
      setCall({ speaking: speakers.map((s) => s.identity) });
    });
    // THE SOUNDS FOLLOW THE ROSTER, NOT THE SFU. A prewarm (roomPrewarm) is a
    // media connection with no seat behind it: a teammate who opened this DM
    // or rested on a face is in the LiveKit room, and nobody's screen says a
    // person is here. Chiming for that connection announces an arrival that
    // did not happen. So a participant earns the join chime when their SEAT
    // shows in the occupancy this client already subscribes to: now, if the
    // row landed first, or the moment it lands (`watchSeatSounds`), which is
    // also the moment a prewarm becomes a real join. One who leaves without
    // ever having been seated leaves in silence.
    r.on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => {
      if (seatedInRoom(roomKey, p.identity)) soundCallJoin();
      else {
        joinChimePending.add(p.identity);
        watchSeatSounds(roomKey);
      }
      rebuildTiles();
    });
    r.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (!joinChimePending.delete(p.identity)) soundCallLeave();
      rebuildTiles();
    });
    r.on(RoomEvent.TrackSubscribed, (track, _pub, participant: RemoteParticipant) => {
      attachAudio(track, participant.identity);
      rebuildTiles();
    });
    r.on(RoomEvent.TrackUnsubscribed, (track, _pub, participant: RemoteParticipant) => {
      detachAudio(track, participant.identity);
      rebuildTiles();
    });
    // A remote UNPUBLISH (peer stopped sharing / turned camera off) is a
    // different event from unsubscribe and must also clear the tile — without
    // this a stopped share leaves a dead hero on the stage.
    r.on(RoomEvent.TrackUnpublished, () => rebuildTiles());
    // The browser refused to play an element until the person interacts
    // (autoplay). LiveKit reports it here; the stage offers Turn on sound, and
    // the next click anywhere in the window unblocks it too.
    r.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      if (self === room) setCall({ audioBlocked: !self.canPlaybackAudio });
    });
    // A teammate starting a share is worth a system banner (lib/calls/shareBanner).
    r.on(RoomEvent.TrackPublished, (pub, participant: RemoteParticipant) => {
      if (self !== room || pub.source !== Track.Source.ScreenShare) return;
      announceScreenShare({ roomKey, identity: participant.identity, name: participant.name, trackSid: pub.trackSid });
    });
    // Teammates' pointers over a screen share, on the data channel.
    bindCallCursors(r);
    r.on(RoomEvent.TrackMuted, rebuildTiles);
    r.on(RoomEvent.TrackUnmuted, rebuildTiles);
    r.on(RoomEvent.LocalTrackPublished, (pub) => {
      rebuildTiles();
      if (pub.source === Track.Source.Microphone) {
        startLevelMeter(room);
        if (r === room) void syncRoomNoiseCancellation(r, readJoinPrefs().noiseCancellation);
      }
    });
    r.on(RoomEvent.LocalTrackUnpublished, (pub) => {
      rebuildTiles();
      if (pub.source === Track.Source.Microphone) stopLevelMeter();
      // Share ended from the browser/OS "stop sharing" bar, camera yanked by
      // a device change: reflect it, so the toggle never lies lit.
      if (pub.source === Track.Source.ScreenShare) {
        setCall({ sharing: false });
        pushFlags();
      }
      if (pub.source === Track.Source.Camera) {
        setCall({ camera: false });
        pushFlags();
      }
    });
    r.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
      // ONLY THE ROOM HOLDING THE CALL MAY END IT. A join superseded by a newer
      // join of the SAME room disconnects its own Room with these listeners
      // still on (`superseded`, the catch below), and that CLIENT_INITIATED
      // read as the call's own drop: it left the room the newer join had just
      // seated, and the far side saw the person leave and come back.
      if (room !== self) return;
      // A window going away: its unload hook already settled the seat, as a
      // handoff or a leave, and there is nothing left here to rejoin.
      if (pageLeaving) return;
      if (useInboxStore.getState().call.roomKey !== roomKey) return;
      // Another WINDOW of mine took this call over (the call panel popping out,
      // or the main window taking it back as the panel closes). Not a
      // disconnect to recover from and not a hang-up: the call is still going,
      // one room over. Hand the room across quietly.
      //
      // The policy lives in callHandoff so a LiveKit version that reports the
      // eviction as a number, a name, or PARTICIPANT_REMOVED cannot hang up a
      // call you just popped out — leaveRoom would delete the seat the other
      // window is sitting in.
      if (
        shouldYieldCallOnDisconnect(reason, {
          elsewhere: hasCallPanel() && !isCallPanelWindow(),
          outlivesWindow: callOutlivesWindow,
        })
      ) {
        void yieldRoomToOtherWindow();
        return;
      }
      // The media gave up under a person who never pressed End: a network
      // drop past livekit-client's own retries, a server draining, a resume
      // the SFU refused. They still want the call, so the call joins the room
      // again with the seat held. Only a removal or our own disconnect ends it
      // here, and those are not a hang-up either: nobody pressed End.
      const rejoin = shouldRejoinAfterDisconnect(reason);
      trackEvent("call_media_lost", { reason: disconnectReasonName(reason), rejoin });
      if (rejoin) void rejoinDroppedCall(roomKey);
      else void leaveCall(undefined, { hangup: false });
    });
    // A RECONNECT IS STILL THE CALL. livekit-client's `Reconnecting` is the
    // media plane repairing itself under a seat that never moved: the row is
    // ours, the heartbeat keeps it, and the people on the far side hear a
    // pause, not a hang-up. Reading it as "connecting" made every consumer of
    // the phase (the desktop's in-huddle report, the seated room the knocks
    // and the auto-scribe watch, the surface lookups) say the call had ended
    // and then that it had begun again. Only a `Disconnected` that livekit
    // gave up on ends it, above.
    r.on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
      const call = useInboxStore.getState().call;
      if (room !== self || call.roomKey !== roomKey) return;
      const repairing = state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting;
      if (repairing && !call.reconnecting) setCall({ reconnecting: true });
      if (state === ConnectionState.Connected && (call.phase !== "connected" || call.reconnecting)) {
        setCall({ phase: "connected", reconnecting: false });
      }
    });

    // The handshake, unless it already happened. A warm room arrives connected,
    // so this is the whole of what a prewarm buys and the reason it is worth
    // holding one: the join goes straight from here to publishing a microphone.
    if (conn) {
      await r.connect(conn.url, conn.token);
      if (superseded(r)) return;
    } else {
      // THE TRACKS THAT ARRIVED BEFORE ANYBODY WAS LISTENING.
      //
      // A warm room was connected long before the handlers above existed, and
      // RoomEvent.TrackSubscribed fires ONCE, at subscription time. So a voice
      // that started while the room was still a prewarm has already been
      // subscribed with no listener to hear it, and `attachAudio` never ran for
      // it — leaving a client that is connected, subscribed, and completely
      // silent, with nothing in its state to say so.
      //
      // Measured on the rig: adopting a warm room after the far side began
      // publishing gave 0 audio elements against a subscribed track. The
      // ordinary path only escaped it by 25ms.
      for (const p of r.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) {
          if (pub.isSubscribed && pub.track) attachAudio(pub.track as RemoteTrack, p.identity);
        }
      }
    }
    // Publish the mic in the muted state the user chose — join is silent by
    // default (the shoulder-tap contract), one keypress to speak.
    const muted = useInboxStore.getState().call.muted;
    const given = opts?.micTrack;
    // A WARM ROOM ARRIVES ALREADY HOLDING A MICROPHONE, muted, published and
    // negotiated by the far side before anybody pressed — which is the whole
    // point of it, and the reason a press is now an unmute rather than a
    // publish. So there is nothing to publish here, and publishing anyway
    // would put two copies of one person's voice in the room.
    //
    // A track the caller handed over is redundant in that case and must be
    // STOPPED rather than dropped: `startBurst` clones the shared device for
    // this hand-off, and a clone nobody stops is a capture nobody closes.
    if (r && warmRoomPublishesMic(r)) {
      if (given) {
        try {
          given.stop();
        } catch {}
      }
      await openMicForJoin(r.localParticipant, { intent: opts?.intent });
    } else if (given && given.readyState === "live") {
      await r.localParticipant.publishTrack(given, MIC_PUBLISH_OPTIONS);
      if (superseded(r)) return;
      // The publication now answers to setMicrophoneEnabled like any other, so
      // the mute the user chose applies to it unchanged.
      if (muted) await r.localParticipant.setMicrophoneEnabled(false);
    } else {
      // The one call in this function that opens a device, and the one that
      // may fail without failing the join.
      await openMicForJoin(r.localParticipant, { intent: opts?.intent });
    }
    if (superseded(r)) return;
    // Whichever way the mic arrived (a warm room's, a burst's, a fresh open),
    // it ends on the device the person chose and carries their noise filter.
    void applyChosenDevices(r);
    void syncRoomNoiseCancellation(r, prefs.noiseCancellation);
    // The bookkeeping catches up here, and a refusal is still this join's
    // failure — it falls to the catch below, which frees the row and tears the
    // media down exactly as it always did.
    await seated;
    if (seatError) throw seatError;
    if (superseded(r)) return;
    startLevelMeter(room);
    setCall({ phase: "connected", reconnecting: false, audioBlocked: !r.canPlaybackAudio });
    startAudioWatch();
    if (!rejoin) soundCallJoin();
    startHeartbeat(roomKey);
    rebuildTiles();
    // The camera can only be applied after connecting: it publishes a track.
    // Not for a handoff, which carries its own camera state across the window
    // boundary and must not have it overwritten by a preference.
    if (opts?.intent === "deliberate" && prefs.cameraOn) await setCamera(true);
  } catch (err: any) {
    // A superseded continuation's failure is not this call's failure.
    if (gen !== callGen) {
      if (r && r !== room) void r.disconnect();
      return;
    }
    teardownMedia();
    if (rejoin) throw err;
    const message =
      isMediaDenial(err)
        ? "Microphone permission denied"
        : humanizeConvexError(err, "Could not join the huddle");
    setCall({ phase: "error", error: message });
    // Free the control-plane row so occupancy doesn't show a ghost.
    convex?.mutation(api.calls.leaveRoom, { room_key: roomKey }).catch(() => {});
  }
}

// ── joining again after the media dropped ─────────────────────────────────
//
// livekit-client spends ~45s on its own retries before it reports a
// `Disconnected`, and some reasons (a resume the SFU refused, the signal socket
// closing) arrive at once. Either way the person is still in the call: the
// seat is held (each attempt's `joinRoom` refreshes it, so the lease never
// lapses), the mute, camera and scribe come back as they were, and the far side
// sees a face that went quiet rather than one that left. The attempts stop when
// the call is over by other means (End, a handoff, another room) or the window
// runs out, and only then does the seat go.
const REJOIN_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000];

function disconnectReasonName(reason: unknown): string {
  if (typeof reason === "number") return DisconnectReason[reason] ?? String(reason);
  return reason == null ? "NONE" : String(reason).slice(0, 32);
}

let rejoinRun = 0;

async function rejoinDroppedCall(roomKey: string): Promise<void> {
  const run = ++rejoinRun;
  const startedAt = Date.now();
  const { camera } = useInboxStore.getState().call;
  const scribe = getScribeStatus().active;
  await stopScribe({ keepLive: true });
  teardownMedia();
  setCall({ reconnecting: true, speaking: [] });
  // Still ours: the room is this one, the call is not over, no newer run took over.
  const stillOurs = () => {
    const call = useInboxStore.getState().call;
    return run === rejoinRun && call.roomKey === roomKey && call.phase === "connected";
  };
  let attempts = 0;
  for (const delay of REJOIN_DELAYS_MS) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (!stillOurs()) return;
    attempts++;
    try {
      await joinCallHere(roomKey, { rejoin: true });
    } catch {
      continue;
    }
    if (!stillOurs() || !room) return;
    trackEvent("call_rejoined", { attempts, ms: Date.now() - startedAt });
    if (camera) await setCamera(true, { remember: false });
    if (scribe && convex && room) {
      await startScribe({ convex, room, roomKey, routes: [] }).catch(() => {});
    }
    return;
  }
  if (!stillOurs()) return;
  trackEvent("call_rejoin_failed", { attempts, ms: Date.now() - startedAt });
  await leaveCall(undefined, { hangup: false });
  setCall({ phase: "error", error: "Lost the connection to the call" });
}

// ── handing the call to another window of my own ──────────────────────────
//
// A call belongs to ONE renderer at a time, because the media does: the Room,
// the mic publication and the audio elements are all module singletons here.
// Popping the call out into its own desktop window therefore has to MOVE it,
// and the move needs a signal both windows agree on.
//
// The signal comes free from the media plane. `mintAccessToken` signs the
// LiveKit identity as the user id, so a second window of mine joining the same
// room is a duplicate identity, and the SFU evicts the older participant with
// DisconnectReason.DUPLICATE_IDENTITY. That gives the exact ordering the
// handoff wants and gives it in the right order: the new window is CONNECTED
// before the old one is told to stand down, so the audio never has a hole in
// the middle of it.
//
// The control plane deliberately takes no part. `call_members` is keyed by
// (user, room), so both windows share ONE row: `joinRoom` for a room I am
// already in just refreshes it. That is why the yield below must not call
// `leaveRoom` — the seat it would free is the seat the OTHER window is now
// sitting in, and freeing it would leave that window in the room with no
// occupancy, no heartbeat and no transcript authorization.

// Set by a window whose disappearance is a HANDOFF rather than a hang-up (the
// call panel, whose closing hands the call back to the main window). It is
// declared while the window lives, not at unload: the beforeunload hook below
// runs before any listener a page registers later, so a flag set at unload time
// would be set too late to be read.
let callOutlivesWindow = false;

export function setCallOutlivesWindow(on: boolean): void {
  callOutlivesWindow = on;
}

// Release the room without ending the call: no leave sound (nothing ended),
// no `leaveRoom` (the seat moved, it did not empty) and no error state (this
// is the plan working). The scribe's local pipes close, but the transcript
// stays live on the server so the window taking over rejoins the same run.
async function yieldRoomToOtherWindow(): Promise<void> {
  callGen++;
  deliberateRoomKey = null;
  walkieJoinedSeat = null;
  callOutlivesWindow = false;
  await stopScribe({ keepLive: true });
  teardownMedia();
  setCall({
    phase: "idle",
    roomKey: null,
    speaking: [],
    camera: false,
    sharing: false,
    error: null, errorFix: null,
    muted: true,
    reconnecting: false,
  });
}

/** `roomKey`: the seat the card shows, for when this engine holds none of
 *  its own (a reloaded window whose row on the server outlived it): the row
 *  is what everyone else sees, so End must be able to delete it regardless.
 *  A leave is a hang-up (the person pressed End) unless `hangup: false` says
 *  the call fell away under them: the server stops a recording the moment
 *  the last teammate hangs up, and gives a fall-away the time to come back
 *  (calls.leaveRoom). */
export async function leaveCall(roomKey?: string, opts?: { hangup?: boolean }): Promise<void> {
  const hangup = opts?.hangup !== false;
  if (voiceHostElsewhere() && !currentRoomKey) {
    // The host hangs up; this window lets go of the row at the press too.
    noteLeft(roomKey ?? useInboxStore.getState().call.roomKey);
    if (await sendVoiceCommand("leaveCall", [roomKey ?? null, hangup])) return;
  }
  return leaveCallHere(roomKey, hangup);
}

/** Hanging up is final at the press: the row stops reading the server's seat
 *  and rings for this room as ours, though they outlive the press by the
 *  leave's round trip (seconds, under load). */
function noteLeft(roomKey: string | null | undefined): void {
  if (roomKey) setCall({ left: { roomKey, at: Date.now() } });
}

async function leaveCallHere(shown?: string, hangup = true): Promise<void> {
  const roomKey = currentRoomKey ?? useInboxStore.getState().call.roomKey ?? shown ?? null;
  noteLeft(roomKey);
  callGen++;
  deliberateRoomKey = null;
  walkieJoinedSeat = null;
  // THE SEAT GOES FIRST. Hanging up is a fact about the person, and the row is
  // how everyone else learns it; the scribe's local teardown below is this
  // client's own housekeeping and can take a second or more to settle. Sent
  // ahead of it, so a teammate's row of faces drops ours the moment we press
  // End rather than after our pipes close.
  //
  // Hanging up releases our scribe run but never ENDS the transcript: the
  // huddle may go on without us, and the people still in it are the record.
  // Somebody seated adopts the run (transcripts.start, via auto-scribe) once
  // our seat lease is gone; if we were the last one out, `leaveRoom` ends it
  // server-side the moment the room empties, and the orphan sweep backstops a
  // tab that never got to say goodbye.
  const left =
    convex && roomKey
      ? convex.mutation(api.calls.leaveRoom, { room_key: roomKey, ...(hangup ? { hangup: true } : {}) }).catch(() => {})
      : null;
  // Idle first, then the scribe flush and media teardown: waiting on the flush left the row live for seconds after End.
  setCall({
    phase: "idle",
    roomKey: null,
    speaking: [],
    camera: false,
    sharing: false,
    error: null, errorFix: null,
    muted: true,
    micDenied: false,
    reconnecting: false,
  });
  soundCallLeave();
  await stopScribe({ keepLive: true });
  teardownMedia();
  if (left) await left;
}

/**
 * Take a call over from another window of mine — the receiving half of the
 * handoff above.
 *
 * A DELIBERATE join: no ring (I am already in this room, the seat is mine) and
 * no shoulder-tap mute, because the mic state is not a fresh decision here. It
 * is the state I was already in one window ago, handed across so that popping
 * the call out mid-sentence does not silence me. `muted` is written to the
 * store BEFORE joining, which is what makes `controlJoin` record it and the mic
 * publish honor it — the same order `startHuddle` uses for its unmuted join.
 *
 * The camera can only be applied after connecting: it publishes a track.
 */
export async function takeOverCall(opts: {
  roomKey: string;
  mic: boolean;
  camera: boolean;
  scribe?: boolean;
}): Promise<void> {
  setCall({ muted: !opts.mic });
  await joinCall(opts.roomKey);
  if (useInboxStore.getState().call.phase !== "connected") return;
  // Carried across the window, not chosen again — a camera a walkie burst
  // opened must not become the person's standing preference by being handed off.
  if (opts.camera) await setCamera(true, { remember: false });
  // The scribe follows the call. It resumes into the SAME transcript rather
  // than forking one — `transcripts.start` is idempotent per room — so the
  // words carry straight across the window boundary and the record has no seam
  // where a window happened to change.
  if (opts.scribe && convex && room) {
    await startScribe({ convex, room, roomKey: opts.roomKey, routes: [] }).catch(() => {});
  }
}

/**
 * `remember: false` changes the microphone WITHOUT changing what the person
 * chose for calls — the walkie opening a burst, a snooze closing a listen, a
 * join applying the remembered choice. Everything else is a person pressing
 * Mute or Unmute, and the NEXT deliberate join starts the way this one ended,
 * exactly as `setCamera` does for the camera.
 */
export async function setMuted(muted: boolean, opts?: { remember?: boolean }): Promise<void> {
  if (!muted) void finishDictationEverywhere();
  if (voiceHostElsewhere() && !room && (await sendVoiceCommand("setMuted", [muted, opts ?? {}]))) return;
  return setMutedHere(muted, opts);
}

async function setMutedHere(muted: boolean, opts?: { remember?: boolean }): Promise<void> {
  setCall({ muted });
  if (opts?.remember !== false) rememberMic(!muted);
  if (room) {
    try {
      await room.localParticipant.setMicrophoneEnabled(!muted, undefined, AUDIO_PUBLISH_DEFAULTS);
    } catch (err: any) {
      // The same rule as a join's: a microphone that will not open leaves the
      // seat intact and says why. This is the path "Join live" takes into a
      // room it is already sitting in (applyDeliberateJoin), so a person who
      // steps into a burst with the microphone refused still gets the call —
      // subscribe-only, and told so.
      setCall({ muted: true, micDenied: true, error: await mediaFailureReason("microphone", err), errorFix: "microphone" });
      return;
    }
    // Only UNMUTING can clear it. Muting a seat that has no microphone
    // succeeds trivially — there is nothing to turn off — and reading that as
    // "the device works now" would erase a denial nobody has fixed.
    if (!muted) {
      setCall({ micDenied: false });
      const want = chosenDevice("audioinput");
      if (want) await applyDevice(room, "audioinput", want).catch(() => {});
      void syncRoomNoiseCancellation(room, readJoinPrefs().noiseCancellation);
    }
  }
  pushFlags();
}

/**
 * `remember: false` publishes the camera WITHOUT changing what the person
 * chose for calls. The walkie is the caller: holding the key shows your own
 * face for the length of the burst, and a hold is not a decision about how
 * your next huddle should start. Everything else about the publication is
 * identical, so there is one path that opens a camera and not two.
 */
export async function setCamera(on: boolean, opts?: { remember?: boolean }): Promise<void> {
  if (voiceHostElsewhere() && !room && (await sendVoiceCommand("setCamera", [on, opts ?? {}]))) return;
  return setCameraHere(on, opts);
}

async function setCameraHere(on: boolean, opts?: { remember?: boolean }): Promise<void> {
  setCall({ camera: on });
  // The next deliberate join starts the way this call ends. Written on the
  // INTENT rather than on the outcome below, because a camera that failed to
  // open is still a person who wanted it open. The involuntary paths — a
  // camera yanked by a device change, a track unpublished by the browser —
  // patch `call.camera` directly and never reach here, so nothing the person
  // did not choose can rewrite the preference.
  if (opts?.remember !== false) rememberCamera(on);
  if (room) {
    try {
      const pub = await room.localParticipant.setCameraEnabled(on);
      // Reconcile to what actually happened: enabling can resolve without a
      // publication (no camera, permission denied) and the button must not
      // sit lit over a black tile.
      const live = on ? !!pub?.track && !pub.isMuted : false;
      setCall({ camera: live });
      if (on && !live) setCall({ error: await mediaFailureReason("camera"), errorFix: "camera" });
    } catch (err: any) {
      setCall({ camera: false, error: await mediaFailureReason("camera", err), errorFix: "camera" });
      return;
    }
    rebuildTiles();
  }
  pushFlags();
}

// `sourceId` is a desktop-only pre-selection from the web-owned picker
// (window.__CODECAST_ELECTRON__.getDisplaySources); the shell honors it for
// the very next getDisplayMedia. Browsers ignore it and show their own picker.
export async function setScreenShare(on: boolean, sourceId?: string): Promise<void> {
  // On the desktop a denied Screen Recording permission makes the capture
  // resolve to a black frame rather than fail, so it is checked up front:
  // the notice names the fix instead of publishing nothing.
  if (on && isElectron()) {
    await refreshOsPermissions().catch(() => {});
    const screen = peekOsPermissions().screen;
    if (screen === "off") {
      setCall({ sharing: false, error: permissionHint("screen", screen), errorFix: "screen" });
      return;
    }
  }
  setCall({ sharing: on });
  if (room) {
    try {
      if (on && sourceId) {
        await window.__CODECAST_ELECTRON__?.selectDisplaySource?.(sourceId);
      }
      // audio:false — a huddle shares the screen, not system audio (which
      // Chrome only offers for tabs anyway and doubles the mic path).
      // Capture/encoding for a share of UI: see livekitMedia.ts.
      const pub = await room.localParticipant.setScreenShareEnabled(
        on,
        on ? SCREEN_SHARE_CAPTURE : { audio: false },
        on ? SCREEN_SHARE_PUBLISH : undefined,
      );
      const live = on ? !!pub?.track : false;
      setCall({ sharing: live });
    } catch (err: any) {
      // The picker was cancelled or the platform refused: quietly not shared,
      // never an error banner. Electron surfaces its own denial as
      // NotAllowedError when the display-media handler yields no source.
      setCall({ sharing: false });
      if (err?.name === "NotAllowedError" && !/cancel|abort/i.test(String(err?.message))) {
        setCall({ error: "Screen sharing not permitted", errorFix: "screen" });
      }
      return;
    }
    rebuildTiles();
  }
  pushFlags();
}

// Flag changes ride the next heartbeat anyway; this pushes them immediately
// so occupancy chips track mute/camera in ~1 RTT instead of 15s.
function pushFlags() {
  const { call } = useInboxStore.getState();
  if (!convex || !call.roomKey) return;
  convex
    .mutation(api.calls.heartbeat, {
      room_key: call.roomKey,
      muted: call.muted,
      camera: call.camera,
      sharing: call.sharing,
      languages: localTranscribeLanguages(),
    })
    .catch(() => {});
}

// The live Room, for modules that compose on the media plane (transcription
// taps its audio tracks). Null when no call is up.
export function getRoom(): Room | null {
  return room;
}

/** How many voices are actually attached to the page.
 *
 *  The one honest measure of "can this person hear the room": connected and
 *  subscribed say the media arrived, and a rig proved those can both be true
 *  while the count here is zero and nobody hears anything. Exported for the
 *  test that pins that case, and for a console checking the same thing by
 *  hand. */
export function getAudioElementCount(): number {
  return audioEls.size;
}

// ── can I hear everybody ─────────────────────────────────────────────────

const AUDIO_WATCH_MS = 3_000;
let audioWatch: ReturnType<typeof setInterval> | null = null;
let audioWatchBusy = false;
const lastPackets = new Map<string, number | null>();
const audioMisses = new Map<string, number>();
const reportedFaults = new Set<string>();

function startAudioWatch() {
  if (audioWatch || typeof window === "undefined") return;
  audioWatch = setInterval(() => void checkAudio(), AUDIO_WATCH_MS);
  window.addEventListener("pointerdown", unblockOnGesture, true);
  window.addEventListener("keydown", unblockOnGesture, true);
}

function stopAudioWatch() {
  if (audioWatch) clearInterval(audioWatch);
  audioWatch = null;
  lastPackets.clear();
  audioMisses.clear();
  reportedFaults.clear();
  if (typeof window === "undefined") return;
  window.removeEventListener("pointerdown", unblockOnGesture, true);
  window.removeEventListener("keydown", unblockOnGesture, true);
}

// Autoplay lets go inside a user gesture only, so the unblock rides any
// press in the window while the sound is held.
function unblockOnGesture() {
  if (useInboxStore.getState().call.audioBlocked) void startCallAudio();
}

/** Each remote voice's microphone, as the watch and the repair read it. */
function remoteVoices(r: Room) {
  const out: { identity: string; key: string; track: RemoteTrack | null; expected: boolean }[] = [];
  for (const p of r.remoteParticipants.values()) {
    const pub = p.getTrackPublication(Track.Source.Microphone);
    if (!pub) continue;
    const track = (pub.isSubscribed ? pub.track : null) as RemoteTrack | null;
    const live = !!track && track.mediaStreamTrack?.readyState === "live";
    out.push({ identity: p.identity, key: `${p.identity}:${pub.trackSid}`, track, expected: live && !pub.isMuted });
  }
  return out;
}

function elementPlays(el: HTMLMediaElement, track: RemoteTrack): boolean {
  const src = el.srcObject as MediaStream | null;
  return !!src?.getAudioTracks?.().includes(track.mediaStreamTrack);
}

/** One beat of the watch: judge every voice, repair what is wrong, and name
 *  the voices a repair did not bring back. Exported for tests. */
export async function checkAudio(): Promise<VoiceFault[]> {
  const r = room;
  if (!r || audioWatchBusy) return [];
  audioWatchBusy = true;
  try {
    const voices = remoteVoices(r);
    const readings = await Promise.all(
      voices.map(async (v) => {
        const held = audioEls.get(v.key);
        let packets: number | null = null;
        try {
          packets = ((await (v.track as any)?.getReceiverStats?.()) as any)?.packetsReceived ?? null;
        } catch {}
        const fault = voiceFault({
          identity: v.identity,
          expected: v.expected,
          packets,
          element: held && v.track
            ? { current: held.track === v.track && elementPlays(held.el, v.track), paused: held.el.paused }
            : null,
        });
        const came = arriving(lastPackets.get(v.identity), packets);
        lastPackets.set(v.identity, packets);
        return { v, held, fault, arriving: came };
      }),
    );
    if (r !== room) return [];
    for (const { v, held, fault, arriving: came } of readings) {
      if (fault === "ok" || !v.track) continue;
      if (!reportedFaults.has(`${v.identity}:${fault}`)) {
        reportedFaults.add(`${v.identity}:${fault}`);
        trackEvent("call_audio_fault", { fault, arriving: came });
      }
      if (fault === "paused" && held) {
        held.el.play().catch(() => setCall({ audioBlocked: true }));
      } else {
        if (held) dropAudioEl(v.key, held);
        attachAudio(v.track, v.identity);
      }
    }
    const unheard = unheardAfter(
      audioMisses,
      readings.map((x) => ({ identity: x.v.identity, fault: x.fault, arriving: x.arriving })),
    );
    const prev = useInboxStore.getState().call.unheard ?? [];
    if (prev.join() !== unheard.join()) setCall({ unheard });
    return readings.map((x) => x.fault);
  } finally {
    audioWatchBusy = false;
  }
}

/** Unblock the room's sound after the browser held it (autoplay), and set
 *  every voice playing again. Must run inside a user gesture to work. */
export async function startCallAudio(): Promise<void> {
  if (voiceHostElsewhere() && !room && (await sendVoiceCommand("startCallAudio"))) return;
  const r = room;
  if (!r) return;
  await r.startAudio().catch(() => {});
  for (const { el } of audioEls.values()) void el.play().catch(() => {});
  if (r === room) setCall({ audioBlocked: !r.canPlaybackAudio });
}

/** Rebuild every voice's element from the tracks LiveKit holds now: the
 *  person's own fix for a voice they cannot hear. */
export async function repairCallAudio(): Promise<void> {
  if (voiceHostElsewhere() && !room && (await sendVoiceCommand("repairCallAudio"))) return;
  const r = room;
  if (!r) return;
  for (const v of remoteVoices(r)) {
    const held = audioEls.get(v.key);
    if (held) dropAudioEl(v.key, held);
    if (v.track) attachAudio(v.track, v.identity);
  }
  audioMisses.clear();
  await startCallAudio();
  setCall({ unheard: [] });
}

/** The attach path itself, for the test that proves it is idempotent — a track
 *  reaching it twice must not play the voice twice. */
export function __attachAudioForTest(track: RemoteTrack, participantId: string): void {
  attachAudio(track, participantId);
}

export async function switchDevice(
  kind: "audioinput" | "audiooutput" | "videoinput",
  deviceId: string,
): Promise<void> {
  // Chosen once, applied from now on. This is the write half of "devices
  // remembered" — the read half is the Room's capture defaults above. It is
  // written BEFORE the switch and whether or not a call is live, because the
  // call settings panel offers the same picker with no room to switch: the
  // choice is the person's either way, and the next join reads it.
  rememberDevice(kind, deviceId);
  // A meeting recording holds its own microphone, outside any room.
  if (kind === "audioinput") void switchRecorderMic(deviceId);
  if (!room) return;
  await applyDevice(room, kind, deviceId).catch(() => {});
}

/**
 * Put the room's capture on this device, and know it happened.
 *
 * The microphone is judged by the track itself, never by the room's record of
 * an active device: a mic the room was handed (a walkie burst's clone, a
 * prewarm's) carries no such record. And livekit defers a switch on a MUTED
 * track to its unmute, which it never applies to a track it was handed, so a
 * join that opened on the wrong mic stayed there until the person picked a
 * device again with the mic open. A muted mic is left for `setMutedHere`,
 * which calls this again on the unmute: restarting it now would open a fresh
 * capture that livekit does not know to keep silent.
 */
async function applyDevice(r: Room, kind: DeviceKind, want: string): Promise<void> {
  if (kind !== "audioinput") {
    if ((r.getActiveDevice(kind) ?? "default") !== want) await r.switchActiveDevice(kind, want);
    return;
  }
  const mic = () => r.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack;
  const track = mic();
  const noiseCancellation = readJoinPrefs().noiseCancellation;
  if (track && trackOnDevice(track.mediaStreamTrack, kind, want)) {
    void syncRoomNoiseCancellation(r, noiseCancellation);
    return;
  }
  await r.switchActiveDevice(kind, want);
  const after = mic();
  if (after && !after.isMuted && !trackOnDevice(after.mediaStreamTrack, kind, want)) {
    await after.restartTrack({
      ...micConstraints(undefined, { noiseSuppression: !noiseCancellation }),
      deviceId: { exact: want },
    });
  }
  await syncRoomNoiseCancellation(r, noiseCancellation);
}

/** Toggle enhanced (Krisp) noise cancellation for this call and every future
 *  one. Writes the preference locally at once, and forwards to the desktop
 *  voice-host window when the live room lives there. */
export async function setNoiseCancellation(on: boolean): Promise<void> {
  rememberNoiseCancellation(on);
  if (voiceHostElsewhere() && !room && (await sendVoiceCommand("setNoiseCancellation", [on]))) return;
  if (room) await syncRoomNoiseCancellation(room, on);
}

/** Live WebRTC capture, Krisp, encoder and NetEQ stats for the active huddle. */
export function getAudioStats(): Promise<RoomAudioDiagnostics | null> {
  return getRoomAudioStats(room);
}

/** Every device kind onto the person's current choice. Lists the devices first
 *  when they were never listed with ids, which is a browser before its first
 *  microphone grant: the join that just opened the mic is that grant. */
async function applyChosenDevices(r: Room): Promise<void> {
  if (!knownDevices("audioinput")) await refreshDevices();
  for (const kind of DEVICE_KINDS) {
    const want = chosenDevice(kind);
    if (!want || r !== room) continue;
    await applyDevice(r, kind, want).catch(() => {});
  }
}

// A device that comes or goes mid-call moves the call to the best-ranked one
// plugged in: headphones put on during a call carry it, and pulling them off
// falls back to the next device the person ranked rather than the OS's pick.
onDevicesChanged(() => {
  const want = chosenDevice("audioinput");
  if (want) void switchRecorderMic(want);
  if (room) void applyChosenDevices(room);
});

// ── ringing ───────────────────────────────────────────────────────────────

// Ring people into a room, joining it yourself first (the caller waits
// inside — answering drops each callee straight into a live room). One or
// many recipients: a 1:1 from the avatar bar and a group start from the
// picker are the same call with a longer list. The caller's mic goes LIVE:
// clicking "huddle at someone" is the intent to talk, so they are speaking
// the moment anyone answers (joining an existing room stays muted — the
// shoulder-tap contract — this is the one deliberate exception).
export type StartHuddleOpts = {
  roomKey: string;
  toUserIds: string[];
  anchorTitle?: string;
  ringChannel?: boolean;
  private?: boolean;
};

export async function startHuddle(opts: StartHuddleOpts): Promise<void> {
  if (voiceHostElsewhere() && (await seatViaHost("startHuddle", [opts]))) return;
  return startHuddleHere(opts);
}

async function startHuddleHere(opts: StartHuddleOpts): Promise<void> {
  if (huddleInOtherWindow() && await focusExistingHuddle()) return;
  if (!convex) return;
  setCall({ phase: "ringing_out" as const, roomKey: opts.roomKey, error: null, errorFix: null, muted: !readJoinPrefs().micOn });
  // The ring is on the row from the press: the join takes a second, and the
  // invite goes out only after it, so the stub rings stand from here until
  // ringInto settles them (or the join fails and they are taken back).
  ringStubs(opts.roomKey, opts.toUserIds, true);
  try {
    await joinCall(opts.roomKey, { intent: "deliberate", private: opts.private });
    if (useInboxStore.getState().call.phase !== "connected") {
      ringStubs(opts.roomKey, opts.toUserIds, false);
      return;
    }
    await ringInto(opts.roomKey, opts.toUserIds, opts.anchorTitle, { ringChannel: opts.ringChannel });
  } catch (err: any) {
    ringStubs(opts.roomKey, opts.toUserIds, false);
    setCall({ phase: "error", error: humanizeConvexError(err, "Could not start the huddle") });
  }
}

export type RingOutcome = {
  to_user: string;
  busy: boolean;
  cooldown: boolean;
  in_room?: boolean;
  refused?: string;
};

// Ring people into a room you are already in ("add people"). The ring is
// their grant: a teammate outside the room's anchor may answer it while the
// huddle runs. Ringing/declined state arrives through myCalls.outgoing; the
// outcomes that DON'T ring (cooldown, refused) surface as toasts here, so
// every entry point — group start, chat header, add people — tells the
// caller who was not rung and why.
export async function ringInto(
  roomKey: string,
  toUserIds: string[],
  anchorTitle?: string,
  opts?: { failMessage?: string; ringChannel?: boolean },
): Promise<RingOutcome[]> {
  if (!convex || (toUserIds.length === 0 && !opts?.ringChannel)) return [];
  // The ring is on the row from the press. startHuddle seats the caller
  // first, so until the invite's round trip lands the row would read a live
  // call with nobody on it: an End that turns into a Cancel. A stub ring per
  // person fills that window. A rung person's stub stays until the server's
  // own list replaces it (the push lands a tick after the mutation resolves,
  // and taking the stub back first reads online in between); a person the
  // server did not ring loses theirs when the answer comes.
  ringStubs(roomKey, toUserIds, true);
  try {
    const res = await convex.mutation(api.calls.invite, {
      room_key: roomKey,
      to_users: toUserIds,
      anchor_title: anchorTitle,
      ring_channel: opts?.ringChannel,
    });
    const results: RingOutcome[] = res?.results ?? [];
    const rung = new Set(results.filter((r) => !(r.in_room || r.cooldown || r.refused)).map((r) => String(r.to_user)));
    ringStubs(roomKey, toUserIds.filter((id) => !rung.has(id)), false);
    reportRingOutcomes(results);
    return results;
  } catch (err: any) {
    ringStubs(roomKey, toUserIds, false);
    toast.error(humanizeConvexError(err, opts?.failMessage ?? "Could not ring them"));
    return [];
  }
}

/** Put up (or withdraw) a stub ring per person in myCalls.outgoing while the
 *  invite is in flight (lib/calls/ringStubs). A person the server's own list
 *  already shows ringing gets no stub. A person with a stub gets it again
 *  with a fresh clock: startHuddle stubs at the press and ringInto stubs
 *  again once the join lands, and a join that outlived the first clock would
 *  otherwise leave the stub to expire inside the invite's round trip (the
 *  face reads online, then ringing again when the row lands). A withdrawal
 *  expires the stub's clock, and the list's merge drops it. */
function ringStubs(roomKey: string, toUserIds: string[], on: boolean): void {
  const st = useInboxStore.getState();
  const cur = st.myCalls ?? { incoming: [], outgoing: [], membership: null };
  const outgoing: any[] = cur.outgoing ?? [];
  const now = Date.now();
  let next: any[];
  if (on) {
    const members = teamMembersOf(st);
    const listed = (id: string) =>
      outgoing.some((r) => !isRingStub(r) && String(r.to_user) === id && r.room_key === roomKey && (r.status ?? "ringing") === "ringing");
    const stubs: RingStub[] = toUserIds.filter((id) => !listed(id)).map((id) => ({
      _id: ringStubId(roomKey, id),
      room_key: roomKey,
      to_user: id,
      to_name: memberDisplayName(members.find((m: any) => String(m._id) === id), "Teammate"),
      status: "ringing",
      created_at: now,
      until: now + RING_STUB_MS,
    }));
    if (!stubs.length) return;
    const ids = new Set(stubs.map((s) => s._id));
    next = [...outgoing.filter((r) => !ids.has(String(r._id))), ...stubs];
  } else {
    const ids = new Set(toUserIds.map((id) => ringStubId(roomKey, id)));
    if (!outgoing.some((r) => ids.has(String(r._id)))) return;
    next = outgoing.map((r) => (ids.has(String(r._id)) ? { ...r, until: 0 } : r));
  }
  st.syncTable("myCalls", { ...cur, outgoing: next });
}

// The outcomes worth a sentence. Busy rings quietly and shows as ringing;
// in_room needs no news (they are already here); cooldown and refused mean
// "not rung", which a caller who just promised to ring N people must hear.
function reportRingOutcomes(results: RingOutcome[]): void {
  const members = teamMembersOf(useInboxStore.getState());
  const nameOf = (id: string) =>
    memberDisplayName(members.find((m: any) => String(m._id) === id), "A teammate");
  for (const r of results) {
    if (r.refused) toast.error(`${nameOf(r.to_user)} can't be rung`, { description: "They aren't on this huddle's team." });
    else if (r.cooldown) toast(`${nameOf(r.to_user)} declined a moment ago`, { description: "Try again in a minute." });
  }
}

// May we still enter this room, and is anyone actually in it? Occupancy
// answers both at once: getRoomOccupancy returns a key only for a room the
// caller may join, and only while someone live is in it.
async function roomStillLive(roomKey: string): Promise<boolean> {
  if (!convex) return false;
  const live = await convex
    .query(api.calls.getRoomOccupancy, { room_keys: [roomKey] })
    .catch(() => null);
  return !!(live as any)?.[roomKey]?.length;
}

export async function acceptInvite(inviteId: string, roomKey: string): Promise<void> {
  stopRinging(inviteId);
  if (voiceHostElsewhere() && (await seatViaHost("acceptInvite", [inviteId, roomKey]))) return;
  return acceptInviteHere(inviteId, roomKey);
}

/** The press answers the ring: the card, the toast and the sound all read
 *  myCalls.incoming, so the invite leaves it now, not after the round trip. */
function stopRinging(inviteId: string, ms?: number): void {
  settleRingIn(inviteId, ms);
  const st = useInboxStore.getState();
  const cur = st.myCalls ?? { incoming: [], outgoing: [], membership: null };
  if (cur.incoming?.some((r: any) => String(r._id) === inviteId)) st.syncTable("myCalls", { ...cur });
}

/** Every ring into a room this window is taking a seat in is answered. */
function stopRingsInto(roomKey: string): void {
  for (const r of useInboxStore.getState().myCalls?.incoming ?? []) {
    if (r.room_key === roomKey) stopRinging(String(r._id));
  }
}

/** The ring was answered in another window (the desktop ring window hands
 *  Join to the call window): this one stops ringing too, without waiting on
 *  the server to stop listing the invite. */
export function settleRing(inviteId: string): void {
  stopRinging(inviteId);
}

/** The person is checking their camera and microphone before answering: the
 *  ring goes quiet for as long as that takes, the invite still open. */
export function holdRing(inviteId: string): void {
  stopRinging(inviteId, Number.MAX_SAFE_INTEGER / 2);
}

/** The check closed with no answer: the ring comes back, unless the server
 *  stopped listing it meanwhile (its next push drops it again). */
export function releaseRing(invite: { _id: unknown }): void {
  const id = String(invite._id);
  unsettleRingIn(id);
  const st = useInboxStore.getState();
  const cur = st.myCalls ?? { incoming: [], outgoing: [], membership: null };
  if (cur.incoming?.some((r: any) => String(r._id) === id)) return;
  st.syncTable("myCalls", { ...cur, incoming: [...(cur.incoming ?? []), invite] });
}

async function acceptInviteHere(inviteId: string, roomKey: string): Promise<void> {
  if (huddleInOtherWindow() && await focusExistingHuddle()) return;
  if (!convex) return;
  // Local-first: the dock paints "connecting" the instant Join is clicked;
  // the accept round-trip and the media join settle after. Accepting while in
  // ANOTHER live call must not destroy that call on failure — remember it and
  // restore it if the ring is expired, instead of painting an error over a
  // still-flowing call (which also kills its heartbeat gate).
  const prior = useInboxStore.getState().call;
  const switching =
    prior.roomKey !== roomKey &&
    (prior.phase === "connected" || prior.phase === "connecting");
  // Not over a seat already taken in this very room: a ring answered while
  // auto-listening to the caller's burst joins nothing (joinCall treats it as
  // an intent), so a "connecting" painted here would never be painted over.
  const seated = prior.roomKey === roomKey && prior.phase === "connected";
  if (!seated) setCall({ phase: "connecting", roomKey, error: null, errorFix: null, speaking: [] });
  try {
    const res = await convex.mutation(api.calls.respondInvite, {
      invite_id: inviteId,
      accept: true,
    });
    // A ring always outlives its invite: the ring's clock starts when the
    // invite REACHES the callee, the invite's when the server wrote it, so the
    // last seconds of every ring answer an already-expired invite. Failing
    // there is wrong twice over — the call was still ringing, and the caller
    // is usually still in the room waiting. Answer late and you join anyway
    // whenever the call is genuinely still going; only an empty room ends it.
    if (res?.expired && !(await roomStillLive(roomKey))) {
      if (switching) setCall({ ...prior });
      else setCall({ phase: "error", error: "That call already ended" });
      return;
    }
    // Release the old seat immediately — joinCall tears down its media, but
    // only leaveRoom frees the lease before the 45s sweep.
    if (switching && prior.roomKey) {
      convex.mutation(api.calls.leaveRoom, { room_key: prior.roomKey }).catch(() => {});
    }
    // Join the room the server ACCEPTED: a re-ring can move an invite to a
    // new room after the toast captured the old key. Answering a ring is the
    // most deliberate join there is — somebody called and they picked up — so
    // the mic opens and the camera comes back the way they left it.
    await joinCall(res?.room_key ?? roomKey, { intent: "deliberate" });
  } catch (err: any) {
    if (switching) setCall({ ...prior });
    else setCall({ phase: "error", error: humanizeConvexError(err, "Could not join the huddle") });
  }
}

export async function declineInvite(inviteId: string): Promise<void> {
  stopRinging(inviteId);
  if (!convex) return;
  await convex
    .mutation(api.calls.respondInvite, { invite_id: inviteId, accept: false })
    .catch(() => {});
}

export async function cancelOutgoing(inviteId: string): Promise<void> {
  // A stub (the invite still in flight) has nothing to cancel yet.
  if (!convex || inviteId.startsWith(RING_STUB)) return;
  await convex.mutation(api.calls.cancelInvite, { invite_id: inviteId }).catch(() => {});
}

// ── The locked door ───────────────────────────────────────────────────────
// A huddle is an open room by default; a lock is the exception, and knocking
// is how someone outside asks for it to be lifted for them. Admitting is not

// Every huddle transcribes; the server decides which seated client scribes
// (transcripts.start). Three ways in, one engine: the auto path a connected
// window takes on its own, the manual toggle, and "stop" — which is written
// on the ROOM (calls.setRoomTranscribeOff) so the next client to look does
// not start it straight back up.

export function isDeliberateRoom(roomKey: string | null): boolean {
  return !!roomKey && deliberateRoomKey === roomKey;
}

let autoScribeInFlight: Promise<unknown> | null = null;

/** Ask to scribe the room this window is connected to. Idempotent and quiet:
 *  the server answers observer/off with no pipes opened, and a refusal is
 *  not this window's news (the huddle works without a transcript). */
export function autoScribe(roomKey: string): void {
  if (!convex || !room || currentRoomKey !== roomKey || autoScribeInFlight) return;
  autoScribeInFlight = startScribe({ convex, room, roomKey, routes: [], auto: true })
    .catch(() => false)
    .finally(() => {
      autoScribeInFlight = null;
    });
}

/** The manual Transcribe toggle (and "feed an agent", which needs words):
 *  reopens the room's opt-out, then scribes. The reopen must reach the server
 *  first (transcripts.start refuses a room still opted out), so a room that
 *  was off waits on it; the switch has already painted from the store. */
export async function startTranscribing(
  roomKey: string,
  routes: ScribeRoute[] = [],
): Promise<boolean> {
  if (!convex || !room) return false;
  const store = useInboxStore.getState();
  if (store.callRooms[roomKey]?.transcribe_off) await store.setRoomTranscribeOff(roomKey, false);
  return await startScribe({ convex, room, roomKey, routes });
}

/** "Stop transcribing", for the whole huddle: the room opts out (painted now,
 *  written by the dispatch rail), so no seated client's auto-scribe restarts
 *  it, then this run stops sending words. The huddle's record carries on;
 *  switching back on resumes it. */
export async function stopTranscribing(roomKey: string): Promise<void> {
  void useInboxStore.getState().setRoomTranscribeOff(roomKey, true);
  // Somebody pressed stop mid-sentence: commit the line being spoken (a
  // bounded wait) instead of dropping it with the socket.
  await stopScribe({ graceful: true });
}

// Knock at a locked room. The row paints "knocked" immediately; when someone
// inside admits, their ring arrives and useCallRing answers it for us — a
// door you knocked on does not ask you to answer it.
export async function knockRoom(roomKey: string): Promise<void> {
  if (huddleInOtherWindow() && await focusExistingHuddle()) return;
  if (!convex) return;
  const store = useInboxStore.getState();
  store.noteKnock(roomKey);
  try {
    await convex.mutation(api.calls.knock, { room_key: roomKey });
  } catch (err: any) {
    store.clearKnock(roomKey);
    toast.error(humanizeConvexError(err, "Could not knock"));
  }
}

// Let a knocker in: ring them into the room. The ring IS the grant, so this
// works while the door stays locked to everyone else — and their client
// answers it by itself, since they asked for this door.
//
// The authority to widen a room is MEMBERSHIP, not a seat (calls.invite): a
// teammate who walked in through the open door can lock the room but cannot
// admit into it. That refusal gets its own words rather than the ring's.
export async function admitKnock(roomKey: string, userId: string): Promise<void> {
  await ringInto(roomKey, [userId], undefined, {
    failMessage: "Could not let them in — only this room's own people can admit",
  });
}

/**
 * Host: carry out a call gesture another window sent (lib/calls/walkie's
 * `runVoiceCommand` hands the ones it does not own here). The same functions
 * the remote would have run, minus the forwarding they begin with.
 *
 * A deliberate join for a room OTHER than the one this host is already
 * talking in does what the remote's own join used to do when a huddle lived
 * in another window: it raises the huddle rather than switching rooms under
 * the person mid-sentence.
 */
export async function runCallCommand(cmd: string, args: unknown[]): Promise<void> {
  const a = args as any[];
  switch (cmd) {
    case "joinCall": {
      const roomKey = String(a[0]);
      const opts = (a[1] && typeof a[1] === "object" ? a[1] : {}) as JoinOpts;
      const call = useInboxStore.getState().call;
      const busy = call.roomKey && call.roomKey !== roomKey && (call.phase === "connected" || call.phase === "connecting");
      if (opts.intent === "deliberate" && busy && !opts.walkieJoin) {
        await showCallPanel();
        return;
      }
      return joinCallHere(roomKey, opts);
    }
    case "leaveCall":
      return leaveCallHere(typeof a[0] === "string" ? a[0] : undefined, a[1] !== false);
    case "setMuted":
      return setMutedHere(!!a[0], a[1] && typeof a[1] === "object" ? a[1] : undefined);
    case "setCamera":
      return setCameraHere(!!a[0], a[1] && typeof a[1] === "object" ? a[1] : undefined);
    case "setNoiseCancellation":
      if (room) await syncRoomNoiseCancellation(room, !!a[0]);
      return;
    case "startCallAudio":
      return startCallAudio();
    case "repairCallAudio":
      return repairCallAudio();
    case "startHuddle":
      return a[0] && typeof a[0] === "object" ? startHuddleHere(a[0]) : undefined;
    case "acceptInvite":
      return acceptInviteHere(String(a[0]), String(a[1]));
    default:
      return;
  }
}

// Over HTTP, not through the client. This used to write the mutation to the
// WebSocket, which is torn down before the frame leaves — measured while
// chasing the same bug one file over, and it meant this guard had never once
// done its job: every tab that died mid-call left its row for the lease to
// clear. See lib/keepaliveMutation.
// Set the moment the page starts to go, before livekit's own page-leave
// handlers run (they are added on connect, these at load), so the Room's
// `Disconnected` can tell a window closing from a page the browser froze. A
// cancelled unload clears it.
let pageLeaving = false;

if (typeof window !== "undefined") {
  const leaving = () => {
    pageLeaving = true;
    setTimeout(() => (pageLeaving = false), 5_000);
  };
  window.addEventListener("pagehide", leaving);
  window.addEventListener("beforeunload", () => {
    leaving();
    // `callOutlivesWindow` is the call panel closing on purpose: the seat is
    // shared with the window taking the call back, so freeing it here would
    // evict the window that is mid-join. The row is not ours alone to drop.
    if (currentRoomKey && !callOutlivesWindow) {
      mutateOnUnload(api.calls.leaveRoom, { room_key: currentRoomKey });
    }
  });
}

// Dev console access, mirroring window.__inboxStore: inspect the live Room,
// tiles and mic level from the browser console / a verification harness
// without a second module instance (a dynamic import() of this file resolves
// to a DIFFERENT instance whose Room is null — see the __inboxStore note).
if (typeof window !== "undefined" && import.meta.env.DEV) {
  (window as any).__callManager = {
    room: () => room,
    tiles: getCallTiles,
    micLevel: getMicLevel,
    rebuildTiles,
    bound: () => !!convex,
    convexHandle: () => convex,
    // Actions exposed for dev-console driving and e2e harnesses: a dynamic
    // import() of this file creates a SECOND module instance whose room/convex
    // are null, so a harness must reach the app's instance through here.
    joinCall,
    leaveCall,
    takeOverCall,
    startTranscribing,
    stopTranscribing,
    setMuted,
    setCamera,
    setNoiseCancellation,
    setScreenShare,
    startHuddle,
    ringInto,
    audioStats: getAudioStats,
  };
}

// Editing this file mid call reloads the window on purpose. The room lives in
// this module's state, and a hot swap hands every caller a fresh instance
// with no room while the old one stays connected: End then did nothing and
// the float stayed up over the founder's screen (2026-09-23). A reload drops
// the call honestly instead of leaving a call nobody can end.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
