// What a call sounded like, in numbers, sent once when it ends.
//
// "Voices get compressed or drop out" could not be answered from anything the
// app recorded: the only call events were a voice's element being rebuilt and
// the whole room being lost, and both were near zero while people still heard
// bad calls. This is the missing reading. Each beat of the audio watch hands
// over what the browser's decoder reports for every voice, and the call's end
// sends one summary: how much of what was heard the decoder had to make up to
// cover missing packets, how many stretches were rough, what kind of
// microphone this side talked through, and what cleaned it.
//
// No store and no names: a device's label carries its owner's name, so only
// its kind leaves the machine.
import { isBluetoothAudioDevice } from "./bluetoothAudioHint";

/** The decoder's running totals for one voice (RTCInboundRtpStreamStats). */
export type VoiceStats = {
  packetsReceived?: number;
  packetsLost?: number;
  concealedSamples?: number;
  silentConcealedSamples?: number;
  totalSamplesDuration?: number;
  totalAudioEnergy?: number;
  jitter?: number;
};

export type MicKind = "bluetooth" | "builtin" | "other" | "none";
export type FilterKind = "krisp" | "browser" | "fell_behind";

export type CallQualitySummary = {
  seconds: number;
  mic: MicKind;
  filter: FilterKind;
  filter_stalls: number;
  heard_s: number;
  concealed_ms: number;
  rough_beats: number;
  voice_beats: number;
  lost_pct: number;
  jitter_ms: number;
  soundless_beats: number;
  stopped_beats: number;
  mic_open_beats: number;
  mic_sound_beats: number;
};

/** Opus plays at 48 kHz whatever was captured, and the decoder counts
 *  concealment in samples of what it plays. */
const PLAYOUT_HZ = 48_000;
/** A beat is rough for a voice when this share of it was made up: about one
 *  word in a sentence gone. */
const ROUGH_SHARE = 0.05;
/** A call shorter than this says nothing about how calls sound. */
const MIN_SECONDS = 30;

type Totals = { concealed: number; duration: number; received: number; lost: number; speaking: boolean };

export type CallQuality = {
  startedAt: number;
  last: Map<string, Totals>;
  heardS: number;
  concealedS: number;
  roughBeats: number;
  voiceBeats: number;
  received: number;
  lost: number;
  jitterS: number;
  mic: MicKind;
  filter: FilterKind;
  filterStalls: number;
  soundlessBeats: number;
  stoppedBeats: number;
  micOpenBeats: number;
  micSoundBeats: number;
};

export function newCallQuality(now = Date.now()): CallQuality {
  return {
    startedAt: now,
    last: new Map(),
    heardS: 0,
    concealedS: 0,
    roughBeats: 0,
    voiceBeats: 0,
    received: 0,
    lost: 0,
    jitterS: 0,
    mic: "none",
    filter: "browser",
    filterStalls: 0,
    soundlessBeats: 0,
    stoppedBeats: 0,
    micOpenBeats: 0,
    micSoundBeats: 0,
  };
}

export function micKindOf(label: string | undefined): MicKind {
  if (!label) return "none";
  if (isBluetoothAudioDevice(label)) return "bluetooth";
  return /\(built-in\)|\b(macbook|imac|built-in|internal)\b/i.test(label) ? "builtin" : "other";
}

function totalsOf(s: VoiceStats, speaking: boolean): Totals {
  return {
    speaking,
    // The decoder also "conceals" the quiet after a voice stops; only what it
    // made up in place of speech is a gap somebody heard.
    concealed: Math.max(0, (s.concealedSamples ?? 0) - (s.silentConcealedSamples ?? 0)) / PLAYOUT_HZ,
    duration: s.totalSamplesDuration ?? 0,
    received: s.packetsReceived ?? 0,
    lost: s.packetsLost ?? 0,
  };
}

/**
 * One beat of the watch. `speaking` is a voice that is unmuted and whose
 * packets moved since the last beat: a muted microphone stops sending, and the
 * decoder covering that quiet is not a fault. A beat counts only when the one
 * before it was speaking too, so the beat an unmute lands in, part quiet and
 * part voice, is left out with the quiet. `soundless` and `stopped` are an
 * arriving voice that did not decode to sound while its person talked, and one
 * whose <audio> element's clock stood still.
 */
export function noteVoices(
  q: CallQuality,
  voices: { identity: string; speaking: boolean; stats: VoiceStats | null; soundless?: boolean; stopped?: boolean }[],
): void {
  const seen = new Set<string>();
  for (const v of voices) {
    seen.add(v.identity);
    if (v.speaking && v.soundless) q.soundlessBeats += 1;
    if (v.speaking && v.stopped) q.stoppedBeats += 1;
    if (!v.stats) continue;
    const now = totalsOf(v.stats, v.speaking);
    const prev = q.last.get(v.identity);
    q.last.set(v.identity, now);
    // The first reading is a starting point, and totals that went backwards
    // are a new subscription's: neither is a stretch of this call.
    if (!prev?.speaking || !v.speaking || now.duration < prev.duration) continue;
    const heard = now.duration - prev.duration;
    if (heard <= 0) continue;
    const concealed = Math.min(heard, Math.max(0, now.concealed - prev.concealed));
    q.heardS += heard;
    q.concealedS += concealed;
    q.voiceBeats += 1;
    if (concealed / heard >= ROUGH_SHARE) q.roughBeats += 1;
    q.received += Math.max(0, now.received - prev.received);
    q.lost += Math.max(0, now.lost - prev.lost);
    q.jitterS = Math.max(q.jitterS, v.stats.jitter ?? 0);
  }
  for (const id of [...q.last.keys()]) if (!seen.has(id)) q.last.delete(id);
}

/** What this side is talking through right now, and how many times its noise
 *  filter has fallen behind so far. The last reading stands. */
export function noteMic(q: CallQuality, mic: MicKind, filter: FilterKind, filterStalls = 0): void {
  // A muted join has no capture yet; keep the microphone the call last had.
  if (mic !== "none" || q.mic === "none") q.mic = mic;
  q.filter = filter;
  q.filterStalls = Math.max(q.filterStalls, filterStalls);
}

/** One beat of this side's own open microphone, and whether what it sent held
 *  any sound: packets leave at the same rate either way. */
export function noteSent(q: CallQuality, sound: boolean | null): void {
  if (sound === null) return;
  q.micOpenBeats += 1;
  if (sound) q.micSoundBeats += 1;
}

/** The call's summary, or null for one too short to say anything. */
export function summarizeCall(q: CallQuality, now = Date.now()): CallQualitySummary | null {
  const seconds = Math.round((now - q.startedAt) / 1000);
  if (seconds < MIN_SECONDS) return null;
  const packets = q.received + q.lost;
  return {
    seconds,
    mic: q.mic,
    filter: q.filter,
    filter_stalls: q.filterStalls,
    heard_s: Math.round(q.heardS),
    concealed_ms: Math.round(q.concealedS * 1000),
    rough_beats: q.roughBeats,
    voice_beats: q.voiceBeats,
    lost_pct: packets > 0 ? Math.round((q.lost / packets) * 1000) / 10 : 0,
    jitter_ms: Math.round(q.jitterS * 1000),
    soundless_beats: q.soundlessBeats,
    stopped_beats: q.stoppedBeats,
    mic_open_beats: q.micOpenBeats,
    mic_sound_beats: q.micSoundBeats,
  };
}
