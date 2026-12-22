// The voices this window plays: one hidden <audio> element per remote
// microphone, and the watch that keeps each one playing.
//
// LiveKit relays every voice through the server, and each listener pulls its
// own copy and plays it through its own element. So one voice can go quiet for
// one listener while everybody else hears it (lib/calls/audioHealth has the
// ways). callManager owns the Room and calls in here; nothing here connects or
// leaves.
import { Room, RemoteTrack, Track, type RemoteParticipant, type RemoteTrackPublication } from "livekit-client";
import { useInboxStore } from "../../store/inboxStore";
import { track as trackEvent } from "../analytics";
import { arriving, arrivingNow, sendFault, soundingNow, soundMoved, spokeSince, unheardAfter, voiceFault, type SendFault, type VoiceFault } from "./audioHealth";
import { micKindOf, newCallQuality, noteMic, noteSent, noteVoices, summarizeCall, type CallQuality, type VoiceStats } from "./callQuality";
import { verifyClearMic } from "./joinPrefs";
import { isKrispActiveOnRoom, micSenderState, noiseFilterFellBehind, noiseFilterStalls, repairMicSender, takeNoiseFilterErrors } from "./krispFilter";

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
  setCall({ unheard: [], notArriving: [] });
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
// The last beat's readings, by published microphone (`v.key`) and never by
// person: someone who leaves and comes back is a new microphone counting from
// zero, and judged against the old one's total they read as silent.
type LastBeat = { at: number; packets: number | null; energy: number | null; clock: number | null };
const lastBeats = new Map<string, LastBeat>();
// When the call's link last came back, and the store watch that notes it: a
// drop can come and go between two beats.
let linkBackAt = 0;
let unwatchLink: (() => void) | null = null;
// Voices last found decoding to nothing while their person talked, held until
// sound comes out: a pause in the talk is no evidence that it was fixed.
const soundless = new Set<string>();
const resubscribed = new Set<string>();
const audioMisses = new Map<string, number>();
const reportedFaults = new Set<string>();

/** Judge every voice on a short beat while `getRoom` holds a call. */
export function startAudioWatch(getRoom: () => Room | null) {
  currentRoom = getRoom;
  if (!audioWatch) {
    // A new call: errors kept from before it are not this call's.
    takeNoiseFilterErrors();
    quality = newCallQuality();
    audioWatch = setInterval(() => void checkAudio(), AUDIO_WATCH_MS);
    let dropped = !!useInboxStore.getState().call.reconnecting;
    unwatchLink = useInboxStore.subscribe((s) => {
      const now = !!s.call.reconnecting;
      if (dropped && !now) linkBackAt = Date.now();
      dropped = now;
    });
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

function reportNoiseFilterErrors() {
  for (const error of takeNoiseFilterErrors()) trackEvent("call_noise_filter_error", { step: "stop", error });
}

function stopAudioWatch() {
  // What this call's last beat did not get to, reported as this call's.
  if (audioWatch) reportNoiseFilterErrors();
  if (audioWatch) clearInterval(audioWatch);
  audioWatch = null;
  ownMic = null;
  lastSent = null;
  lastSentEnergy = null;
  sendMisses = 0;
  sendFaultSeen = null;
  reportedSendFaults.clear();
  if (useInboxStore.getState().call.micNotSent) setCall({ micNotSent: false });
  const heard = quality && summarizeCall(quality);
  quality = null;
  if (heard) trackEvent("call_audio_quality", heard);
  lastBeats.clear();
  unwatchLink?.();
  unwatchLink = null;
  linkBackAt = 0;
  soundless.clear();
  resubscribed.clear();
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
  const out: { identity: string; key: string; person: RemoteParticipant; pub: RemoteTrackPublication; track: RemoteTrack | null; expected: boolean }[] = [];
  for (const p of r.remoteParticipants.values()) {
    const pub = p.getTrackPublication(Track.Source.Microphone);
    if (!pub) continue;
    const track = (pub.isSubscribed ? pub.track : null) as RemoteTrack | null;
    const live = !!track && track.mediaStreamTrack?.readyState === "live";
    out.push({ identity: p.identity, key: `${p.identity}:${pub.trackSid}`, person: p, pub, track, expected: live && !pub.isMuted });
  }
  return out;
}

function elementPlays(el: HTMLMediaElement, track: RemoteTrack): boolean {
  const src = el.srcObject as MediaStream | null;
  return !!src?.getAudioTracks?.().includes(track.mediaStreamTrack);
}

/** How long an unsubscribe has to take the old copy down. */
const UNSUBSCRIBE_MS = 2_000;

/**
 * A new copy of one voice from the server: the repair tried for a copy that
 * arrives and decodes to nothing, which rebuilding the element cannot touch. A
 * new copy gets a new receiver, the part of a rejoin this side can do alone;
 * no call has yet shown it bringing a voice back. The old copy has to be gone
 * before the new one is asked for, or the two requests cancel out; and the
 * voice is asked for again whatever happens in between.
 */
async function resubscribe(pub: RemoteTrackPublication): Promise<void> {
  if (typeof pub.setSubscribed !== "function") return;
  pub.setSubscribed(false);
  try {
    for (let waited = 0; pub.track && waited < UNSUBSCRIBE_MS; waited += 50) await new Promise((r) => setTimeout(r, 50));
  } finally {
    pub.setSubscribed(true);
  }
}

/** One beat of the watch: judge every voice, repair what is wrong, and name
 *  the voices a repair did not bring back. */
export async function checkAudio(): Promise<VoiceFault[]> {
  const r = currentRoom();
  if (!r || audioWatchBusy) return [];
  checkOwnMic(r);
  audioWatchBusy = true;
  try {
    await checkOwnSend(r);
    const at = Date.now();
    const readings = await Promise.all(
      remoteVoices(r).map(async (v) => {
        const held = audioEls.get(v.key);
        const stats = v.track ? await voiceStats(v.track) : null;
        const packets = stats?.packetsReceived ?? null;
        const energy = stats?.totalAudioEnergy ?? null;
        const clock = held?.el.currentTime ?? null;
        const last = lastBeats.get(v.key);
        const came = arriving(last?.packets, packets);
        // A dropped signal link freezes the server's word on who is speaking.
        const spoke =
          !!last && v.expected && !useInboxStore.getState().call.reconnecting && spokeSince(v.person, last.at, at, linkBackAt);
        const sounding = soundingNow(last?.energy, energy, spoke);
        const fault = voiceFault({
          identity: v.identity,
          expected: v.expected,
          packets,
          element: held && v.track
            ? { current: held.track === v.track && elementPlays(held.el, v.track), paused: held.el.paused }
            : null,
          arriving: arrivingNow(last?.packets, packets),
          sounding,
        });
        lastBeats.set(v.key, { at, packets, energy, clock });
        if (fault === "soundless") soundless.add(v.key);
        else if (sounding || v.pub.isMuted) soundless.delete(v.key);
        if (sounding) resubscribed.delete(v.key);
        const unsure = fault === "ok" && soundless.has(v.key);
        const stopped = clock !== null && clock === last?.clock;
        return { v, held, fault, arriving: came, stats, unsure, stopped };
      }),
    );
    if (r !== currentRoom()) return [];
    if (quality) {
      noteVoices(quality, readings.map((x) => ({ identity: x.v.identity, speaking: x.v.expected && x.arriving, stats: x.stats, soundless: x.fault === "soundless", stopped: x.stopped })));
    }
    for (const { v, held, fault, arriving: came } of readings) {
      if (fault === "ok" || !v.track) continue;
      if (!reportedFaults.has(`${v.key}:${fault}`)) {
        reportedFaults.add(`${v.key}:${fault}`);
        trackEvent("call_audio_fault", { fault, arriving: came });
      }
      // Nothing here can bring back a voice the speaker stopped sending.
      if (fault === "silent") continue;
      if (fault === "soundless") {
        // Once: each new copy is a gap of its own, and past the first the
        // notice's own press asks for another.
        if (!resubscribed.has(v.key)) {
          resubscribed.add(v.key);
          void resubscribe(v.pub);
        }
        continue;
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
      readings.map((x) => ({ identity: x.v.identity, fault: x.fault, arriving: x.arriving, unsure: x.unsure })),
    );
    // A voice whose element fails is this window's to repair; a voice whose
    // packets stopped is the speaker's (their own watch repairs it), so it is
    // named apart and offers no fix here.
    const silentIds = new Set(readings.filter((x) => x.fault === "silent").map((x) => x.v.identity));
    const fixable = unheard.filter((id) => !silentIds.has(id));
    const notArriving = unheard.filter((id) => silentIds.has(id));
    const call = useInboxStore.getState().call;
    if ((call.unheard ?? []).join() !== fixable.join()) setCall({ unheard: fixable });
    if ((call.notArriving ?? []).join() !== notArriving.join()) setCall({ notArriving });
    return readings.map((x) => x.fault);
  } finally {
    audioWatchBusy = false;
  }
}

/**
 * One voice's receive totals. LiveKit's `getReceiverStats` (2.21) leaves out
 * the packet counts, and without them no voice ever read as arriving: the
 * "no sound from" notice could not fire and every call reported zero seconds
 * heard. So the receiver's own inbound-rtp report is read for them.
 */
async function voiceStats(track: RemoteTrack): Promise<VoiceStats | null> {
  const receiver: RTCRtpReceiver | undefined = (track as any).receiver;
  try {
    if (receiver?.getStats) {
      let out: VoiceStats | null = null;
      (await receiver.getStats()).forEach((v: any) => {
        if (v.type !== "inbound-rtp") return;
        out = {
          packetsReceived: v.packetsReceived,
          packetsLost: v.packetsLost,
          concealedSamples: v.concealedSamples,
          silentConcealedSamples: v.silentConcealedSamples,
          totalSamplesDuration: v.totalSamplesDuration,
          totalAudioEnergy: v.totalAudioEnergy,
          jitter: v.jitter,
        };
      });
      return out;
    }
    return ((await (track as any).getReceiverStats?.()) as VoiceStats | undefined) ?? null;
  } catch {
    return null;
  }
}

// ── is my own voice leaving ──────────────────────────────────────────────
//
// Every listener's watch above sees only what reaches it, and a voice that
// stops leaving its own machine looks the same to all of them. The speaker is
// the one who can fix it, and the one who has to know: on 2026-12-19 a voice
// went silent mid-sentence twice and the speaker learned it from the others
// saying so (ct-114721). So the watch also reads this side's sender on each
// beat, repairs what it finds, and says so when the repair did not take.

let lastSent: number | null = null;
let lastSentEnergy: number | null = null;
let sendMisses = 0;
let sendFaultSeen: SendFault | null = null;
const reportedSendFaults = new Set<SendFault>();

/** What this side has sent so far: packets, and the sound that went into them. */
async function sentTotals(sender: RTCRtpSender | undefined): Promise<{ packets: number | null; energy: number | null }> {
  const out: { packets: number | null; energy: number | null } = { packets: null, energy: null };
  try {
    (await sender?.getStats?.())?.forEach((v: any) => {
      if (v.type === "outbound-rtp" && typeof v.packetsSent === "number") out.packets = (out.packets ?? 0) + v.packetsSent;
      if (v.type === "media-source" && typeof v.totalAudioEnergy === "number") out.energy = v.totalAudioEnergy;
    });
  } catch {}
  return out;
}

function reportSendFault(r: Room, fault: SendFault, repaired: boolean) {
  if (fault === "ok" || reportedSendFaults.has(fault)) return;
  reportedSendFaults.add(fault);
  const track: any = r.localParticipant?.getTrackPublication?.(Track.Source.Microphone)?.track;
  const raw: MediaStreamTrack | undefined = track?._mediaStreamTrack ?? track?.mediaStreamTrack;
  trackEvent("call_mic_send_fault", {
    fault,
    repaired,
    mic: micKindOf(raw?.label),
    filter: noiseFilterFellBehind(r) ? "fell_behind" : isKrispActiveOnRoom(r) ? "krisp" : "browser",
    filter_stalls: noiseFilterStalls(r),
  });
}

async function checkOwnSend(r: Room): Promise<SendFault> {
  reportNoiseFilterErrors();
  const pub: any = r.localParticipant?.getTrackPublication?.(Track.Source.Microphone);
  const track: any = pub?.audioTrack ?? pub?.track;
  const call = useInboxStore.getState().call;
  const open = !!track && !pub.isMuted && !call.muted && !call.reconnecting;
  const { packets: sent, energy } = open ? await sentTotals(track.sender) : { packets: null, energy: null };
  if (quality) noteSent(quality, soundMoved(lastSentEnergy, energy));
  lastSentEnergy = energy;
  const fault = sendFault({ open, sender: micSenderState(r), sent }, lastSent);
  lastSent = sent;
  if (fault === "ok") {
    if (sendFaultSeen) reportSendFault(r, sendFaultSeen, true);
    sendFaultSeen = null;
    sendMisses = 0;
    if (call.micNotSent) setCall({ micNotSent: false });
    return fault;
  }
  sendMisses += 1;
  // One beat is repaired quietly; still faulted on the next, it is the
  // person's to know, and what the repair could not do is reported.
  if (sendMisses >= 2) {
    if (!call.micNotSent) setCall({ micNotSent: true });
    reportSendFault(r, sendFaultSeen ?? fault, false);
  }
  sendFaultSeen ??= fault;
  await repairMicSender(r);
  return fault;
}

/** The person's own press on "your mic isn't reaching anyone": the same
 *  repair the watch tries, at once, and the next beat judges it. */
export async function repairOwnMic(r: Room | null): Promise<void> {
  if (r) await repairMicSender(r);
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
    if (soundless.has(v.key)) void resubscribe(v.pub);
  }
  audioMisses.clear();
  await playRoomAudio(r);
  setCall({ unheard: [], notArriving: [] });
}
