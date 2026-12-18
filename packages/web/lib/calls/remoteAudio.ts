// The voices this window plays: one hidden <audio> element per remote
// microphone, and the watch that keeps each one playing.
//
// LiveKit relays every voice through the server, and each listener pulls its
// own copy and plays it through its own element. So one voice can go quiet for
// one listener while everybody else hears it (lib/calls/audioHealth has the
// ways). callManager owns the Room and calls in here; nothing here connects or
// leaves.
import { Room, RemoteTrack, Track } from "livekit-client";
import { useInboxStore } from "../../store/inboxStore";
import { track as trackEvent } from "../analytics";
import { arriving, unheardAfter, voiceFault, type VoiceFault } from "./audioHealth";
import { micKindOf, newCallQuality, noteMic, noteVoices, summarizeCall, type CallQuality, type VoiceStats } from "./callQuality";
import { verifyClearMic } from "./joinPrefs";
import { isKrispActiveOnRoom, noiseFilterFellBehind, noiseFilterStalls } from "./krispFilter";

type Held = { el: HTMLMediaElement; track: RemoteTrack };

let audioHost: HTMLElement | null = null;
// Each voice's element, with the RemoteTrack it was made for: LiveKit makes a
// new track object for every subscription, and an element bound to the old
// one plays nothing.
const audioEls = new Map<string, Held>();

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

export function attachAudio(track: RemoteTrack, participantId: string) {
  if (track.kind !== Track.Kind.Audio) return;
  const key = `${participantId}:${track.sid}`;
  const held = audioEls.get(key);
  // Idempotent for the SAME track: the prewarm sweep and the TrackSubscribed
  // listener can both reach it, and a second element would play the voice
  // twice. A different track object under the same sid is a resubscription,
  // and the old element is bound to a track that no longer carries anything:
  // replace it, or the voice stays silent here while everybody else hears it.
  if (held?.track === track) return;
  if (held) dropAudioEl(key, held);
  const el = track.attach();
  el.dataset.participant = participantId;
  ensureAudioHost().appendChild(el);
  audioEls.set(key, { el, track });
}

function dropAudioEl(key: string, held: Held) {
  try {
    held.track.detach(held.el);
  } catch {}
  held.el.remove();
  audioEls.delete(key);
}

export function detachAudio(track: RemoteTrack, participantId: string) {
  const key = `${participantId}:${track.sid}`;
  const held = audioEls.get(key);
  // Only this track's element: a stale unsubscribe for a track already
  // replaced must not take down the element playing its successor.
  if (held && held.track !== track) return;
  track.detach().forEach((e) => e.remove());
  if (held) dropAudioEl(key, held);
}

export function audioElementCount(): number {
  return audioEls.size;
}

/** Every element gone and the watch stopped: the call's media is going. */
export function clearAudio() {
  stopAudioWatch();
  for (const { el } of audioEls.values()) el.remove();
  audioEls.clear();
  markAudioBlocked(false);
  setCall({ unheard: [] });
}

/** Whether the browser is holding the room's sound (autoplay), with the one
 *  thing that undoes it: a press in the window. The press listeners exist only
 *  while the sound is held, so a call that plays never leaves a listener on
 *  the window, and clearing the block always takes them off. */
export function markAudioBlocked(blocked: boolean) {
  if (useInboxStore.getState().call.audioBlocked !== blocked) setCall({ audioBlocked: blocked });
  if (typeof window === "undefined" || blocked === gestureArmed) return;
  gestureArmed = blocked;
  const toggle = blocked ? window.addEventListener : window.removeEventListener;
  toggle.call(window, "pointerdown", unblockOnGesture, true);
  toggle.call(window, "keydown", unblockOnGesture, true);
}

/** A Room says it may not play sound only with an explicit false. */
export function roomBlocked(r: Room): boolean {
  return r.canPlaybackAudio === false;
}

// ── can I hear everybody ─────────────────────────────────────────────────

const AUDIO_WATCH_MS = 3_000;
let audioWatch: ReturnType<typeof setInterval> | null = null;
let audioWatchBusy = false;
let currentRoom: () => Room | null = () => null;
let gestureArmed = false;
const lastPackets = new Map<string, number | null>();
const audioMisses = new Map<string, number>();
const reportedFaults = new Set<string>();

/** Judge every voice on a short beat while `getRoom` holds a call. */
export function startAudioWatch(getRoom: () => Room | null) {
  currentRoom = getRoom;
  if (!audioWatch) {
    quality = newCallQuality();
    audioWatch = setInterval(() => void checkAudio(), AUDIO_WATCH_MS);
  }
  checkOwnMic(getRoom());
}

// What the call sounded like, kept beat by beat and sent when it ends
// (lib/calls/callQuality).
let quality: CallQuality | null = null;

// The mirror of the watch, for this window's own microphone: each capture the
// call opens (the join's, an unmute's, a device switch's) is a moment to ask
// whether the microphone a call prefers over a headset's is alive (joinPrefs).
let ownMic: MediaStreamTrack | null = null;

function checkOwnMic(r: Room | null) {
  const track: any = r?.localParticipant?.getTrackPublication?.(Track.Source.Microphone)?.track;
  const raw: MediaStreamTrack | null = track?._mediaStreamTrack ?? track?.mediaStreamTrack ?? null;
  if (quality && r) {
    const filter = noiseFilterFellBehind(r) ? "fell_behind" : isKrispActiveOnRoom(r) ? "krisp" : "browser";
    noteMic(quality, raw?.readyState === "live" ? micKindOf(raw.label) : "none", filter, noiseFilterStalls(r));
  }
  if (raw === ownMic) return;
  // Devices not listed yet: this capture is asked about again on the next beat.
  if (raw?.readyState === "live" && !verifyClearMic()) return;
  ownMic = raw;
}

function stopAudioWatch() {
  if (audioWatch) clearInterval(audioWatch);
  audioWatch = null;
  ownMic = null;
  const heard = quality && summarizeCall(quality);
  quality = null;
  if (heard) trackEvent("call_audio_quality", heard);
  lastPackets.clear();
  audioMisses.clear();
  reportedFaults.clear();
}

// Autoplay lets go inside a user gesture only, so the unblock rides any
// press in the window while the sound is held.
function unblockOnGesture() {
  void playRoomAudio(currentRoom());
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
 *  the voices a repair did not bring back. */
export async function checkAudio(): Promise<VoiceFault[]> {
  const r = currentRoom();
  if (!r || audioWatchBusy) return [];
  checkOwnMic(r);
  audioWatchBusy = true;
  try {
    const readings = await Promise.all(
      remoteVoices(r).map(async (v) => {
        const held = audioEls.get(v.key);
        let stats: VoiceStats | null = null;
        try {
          stats = ((await (v.track as any)?.getReceiverStats?.()) as VoiceStats | undefined) ?? null;
        } catch {}
        const packets = stats?.packetsReceived ?? null;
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
        return { v, held, fault, arriving: came, stats };
      }),
    );
    if (r !== currentRoom()) return [];
    if (quality) {
      noteVoices(quality, readings.map((x) => ({ identity: x.v.identity, speaking: x.v.expected && x.arriving, stats: x.stats })));
    }
    for (const { v, held, fault, arriving: came } of readings) {
      if (fault === "ok" || !v.track) continue;
      if (!reportedFaults.has(`${v.identity}:${fault}`)) {
        reportedFaults.add(`${v.identity}:${fault}`);
        trackEvent("call_audio_fault", { fault, arriving: came });
      }
      if (fault === "paused" && held) {
        held.el.play().catch(() => markAudioBlocked(true));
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
export async function playRoomAudio(r: Room | null): Promise<void> {
  if (!r) return;
  await r.startAudio().catch(() => {});
  for (const { el } of audioEls.values()) void el.play().catch(() => {});
  if (r === currentRoom()) markAudioBlocked(roomBlocked(r));
}

/** Rebuild every voice's element from the tracks LiveKit holds now. */
export async function rebuildRoomAudio(r: Room | null): Promise<void> {
  if (!r) return;
  for (const v of remoteVoices(r)) {
    const held = audioEls.get(v.key);
    if (held) dropAudioEl(v.key, held);
    if (v.track) attachAudio(v.track, v.identity);
  }
  audioMisses.clear();
  await playRoomAudio(r);
  setCall({ unheard: [] });
}
