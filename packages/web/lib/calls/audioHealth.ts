// Can this person actually hear each voice in the room?
//
// LiveKit relays every voice through the server, and each listener pulls its
// own copy and plays it through its own <audio> element. So one voice can go
// quiet for one listener while everybody else hears it: the copy arrives and
// the element holding it is missing, bound to a track LiveKit has since
// replaced, or paused by the browser. Nothing in LiveKit's state says so, and
// on 2026-11-27 a huddle ran for minutes with Ashot hearing Samvit and not
// Jason while Samvit heard both.
//
// The call manager probes every voice on a short beat and hands the readings
// here. This file only judges them; callManager does the repairs.

export type VoiceElementProbe = {
  /** The element plays the track LiveKit holds for this voice right now. */
  current: boolean;
  /** The element is paused (autoplay refused it, or it stalled). */
  paused: boolean;
};

export type VoiceProbe = {
  identity: string;
  /** Subscribed with a live track, and the speaker's mic is not muted. */
  expected: boolean;
  /** RTP packets received for this voice so far, when the receiver says. */
  packets: number | null;
  /** The element this window plays the voice through, or null for none. */
  element: VoiceElementProbe | null;
  /** Packets moved since the last beat: true, false, or null before there
   *  are two readings to compare. */
  arriving?: boolean | null;
  /** The voice came out of this machine's decoder since the last beat
   *  (`soundingNow`): null while there is nothing to judge it by. */
  sounding?: boolean | null;
};

/** What is wrong with one voice, or "ok". `missing`: no element at all.
 *  `stale`: an element bound to a track LiveKit has replaced. `paused`: the
 *  right element, not playing. `silent`: an open microphone whose packets
 *  stopped reaching this machine, which no repair here can fix: the speaker's
 *  side stopped sending (their own watch repairs it, `sendFault`).
 *  `soundless`: the packets arrive, the room hears the person talking, and
 *  nothing is decoded here. */
export type VoiceFault = "ok" | "missing" | "stale" | "paused" | "silent" | "soundless";

export function voiceFault(p: VoiceProbe): VoiceFault {
  if (!p.expected) return "ok";
  if (!p.element) return "missing";
  if (!p.element.current) return "stale";
  if (p.element.paused) return "paused";
  if (p.arriving === false) return "silent";
  if (p.sounding === false) return "soundless";
  return "ok";
}

/** Packets moved since the last beat, or null when there is nothing to
 *  compare yet: a count that went backwards is a new receiver's, starting
 *  from zero. */
export function arrivingNow(prev: number | null | undefined, now: number | null): boolean | null {
  return prev == null || now == null || now < prev ? null : now > prev;
}

/** The least a beat of anything audible adds to WebRTC's `totalAudioEnergy`
 *  (level squared, times seconds). The server calls a person speaking from
 *  about -35 dBFS, which passes this within a hundredth of a second. */
const SOUND_ENERGY = 1e-6;

/** Whether an energy total grew by anything audible since the last beat, or
 *  null when there is nothing to compare (a new counter starts from zero). */
export function soundMoved(prev: number | null | undefined, now: number | null): boolean | null {
  return prev == null || now == null || now < prev ? null : now - prev >= SOUND_ENERGY;
}

/** How long a person has been speaking before their voice must have reached
 *  this decoder: the server's word can come ahead of the jitter buffer. */
const SPEECH_SETTLE_MS = 500;
/** How far the server's word can trail the sound it is about. It measures in
 *  400 ms windows and sends changes on a 400 ms loop of its own, and then the
 *  word has to travel. */
const SPEECH_NEWS_LAG_MS = 1_500;

/** Must this person's speech have been decoded since `since`? LiveKit's server
 *  measures speech on the audio it is sent, so its word holds whatever this
 *  machine makes of its own copy. But only a start carries a time, the time
 *  the news landed, so speech counts only when its sound falls after `since`
 *  at either end of that lag: a word heard just before a beat is news just
 *  after it. `trusted` is when the link last came back: a resume does not
 *  repeat who is speaking, so what was known before it may be long over. */
export function spokeSince(
  p: { isSpeaking?: boolean; lastSpokeAt?: Date },
  since: number,
  now = Date.now(),
  trusted = 0,
): boolean {
  const began = p.lastSpokeAt?.getTime();
  if (began == null || began < trusted || now - began < SPEECH_SETTLE_MS) return false;
  const newsFrom = since + SPEECH_NEWS_LAG_MS;
  return p.isSpeaking ? now >= newsFrom : began >= newsFrom;
}

/**
 * Is this voice coming out of the decoder? Packets prove only that something
 * arrives: on 2026-12-21 a listener heard nothing of one person for seven
 * minutes while that person's packets came in steadily and the room heard them
 * talk (ct-116045). A quiet decoder is only a fault against speech, so a beat
 * without any says nothing: null.
 */
export function soundingNow(prev: number | null | undefined, now: number | null, spoke: boolean): boolean | null {
  const moved = soundMoved(prev, now);
  return moved === false && !spoke ? null : moved;
}

// ── is my own voice leaving ───────────────────────────────────────────────

/** What is wrong with this side's own microphone while it reads open, or
 *  "ok". `ended`: the sender holds a stopped capture. `paused`: the device
 *  stopped delivering and LiveKit let go of the sender. `stalled`: everything
 *  reads live and the packets stopped. */
export type SendFault = "ok" | "ended" | "paused" | "stalled";

export type SendProbe = {
  /** Published, unmuted, and the call not reconnecting. */
  open: boolean;
  /** What the sender holds (krispFilter `micSenderState`). */
  sender: "live" | "ended" | "paused" | null;
  /** RTP packets this sender has sent so far, when it says. */
  sent: number | null;
};

/** An open microphone sends 50 packets a second (DTX is off, livekitMedia),
 *  150 a beat. Fewer than this in a beat is a voice that is not leaving. */
const SENT_PER_BEAT_FLOOR = 10;

export function sendFault(p: SendProbe, prevSent: number | null | undefined): SendFault {
  if (!p.open || !p.sender) return "ok";
  if (p.sender !== "live") return p.sender;
  if (prevSent == null || p.sent == null) return "ok";
  // A counter that went backwards is a new sender's, counting from zero: a
  // new starting point, not a stall.
  if (p.sent < prevSent) return "ok";
  return p.sent - prevSent < SENT_PER_BEAT_FLOOR ? "stalled" : "ok";
}

/** Packets moved since the last beat: the voice is reaching this machine. */
export function arriving(prev: number | null | undefined, now: number | null): boolean {
  return prev != null && now != null && now > prev;
}

/**
 * The voices to tell the person about: faulted, and still faulted on the beat
 * after a repair was tried. A voice whose packets arrive and do not play, or an
 * open one whose packets stopped coming. One faulted beat is repaired
 * quietly; a badge that flashes for a fault already fixed is noise. An
 * `unsure` beat (a soundless voice whose person paused) leaves the count.
 */
export function unheardAfter(
  misses: Map<string, number>,
  readings: { identity: string; fault: VoiceFault; arriving: boolean; unsure?: boolean }[],
): string[] {
  const seen = new Set<string>();
  for (const r of readings) {
    seen.add(r.identity);
    if (r.unsure) continue;
    // A silent voice is unheard by definition; every other fault counts only
    // while its packets reach this machine (the element is what fails).
    if (r.fault === "ok" || (!r.arriving && r.fault !== "silent")) misses.delete(r.identity);
    else misses.set(r.identity, (misses.get(r.identity) ?? 0) + 1);
  }
  for (const id of [...misses.keys()]) if (!seen.has(id)) misses.delete(id);
  return [...misses].filter(([, n]) => n >= 2).map(([id]) => id).sort();
}
