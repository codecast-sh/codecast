// Which voice in a recording is the person who recorded it, from the
// recorder's two inputs (docs/architecture/speaker-attribution.md, "The
// recorder's own voice").
//
// The desktop recorder hears a meeting through two inputs: the microphone
// (the person at the computer, and anyone in the room with them) and the
// computer's own audio (everyone on the far end of a Slack huddle or a Zoom
// call). The audio file mixes them, because one file is what a person listens
// to and what Scribe diarizes. Beside it the recorder writes how loud each
// input was every 50 ms (packages/web/lib/calls/trackLevels.ts), and this file
// reads that log against the diarized lines: a voice heard on the microphone while
// the computer was quiet is in the room, and when exactly one voice is in the
// room, it is the person who recorded.
//
// Without the computer's audio (a meeting in a room, a browser) the log says
// nothing about who is who, and nothing is named here.

/** The log as the recorder uploads it. Levels are one byte per hop: 0 for a
 *  hop with no sample, else dBFS + 121 (1 is -120 dBFS, 121 is 0 dBFS). */
export type TrackLevelsFile = { v: 1; hop_ms: number; mic: string; system: string | null };

export type TrackLevels = { hopS: number; mic: Uint8Array; system: Uint8Array | null };

/** A hop is speech on an input when it is this far above that input's own
 *  quiet (its 10th percentile over the recording). */
export const ACTIVE_ABOVE_FLOOR_DB = 15;
/** ...and at least this loud, so a silent input's noise never counts. */
export const ACTIVE_MIN_DBFS = -60;
/** A voice is in the room when at least this share of its sampled speech
 *  was on the microphone alone. */
export const LOCAL_SHARE = 0.8;
/** A voice needs this much sampled speech before it is judged at all. */
export const MIN_VOICE_S = 3;
/** The computer's audio must carry this much speech for the comparison to
 *  mean anything (a huddle nobody else spoke in proves nothing). */
export const MIN_SYSTEM_S = 5;

export function parseTrackLevels(raw: unknown): TrackLevels | null {
  const f = raw as Partial<TrackLevelsFile> | null;
  if (!f || f.v !== 1 || typeof f.hop_ms !== "number" || f.hop_ms <= 0 || typeof f.mic !== "string") return null;
  const mic = fromBase64(f.mic);
  const system = typeof f.system === "string" ? fromBase64(f.system) : null;
  if (!mic) return null;
  return { hopS: f.hop_ms / 1000, mic, system };
}

function fromBase64(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Per hop, whether the input carried speech: above its own floor and above
 *  the absolute minimum. A hop with no sample is never active. */
export function activeHops(levels: Uint8Array): Uint8Array {
  const sampled = [...levels].filter((b) => b > 0).sort((a, b) => a - b);
  const out = new Uint8Array(levels.length);
  if (!sampled.length) return out;
  const floor = sampled[Math.floor(sampled.length * 0.1)]!;
  const min = Math.max(floor + ACTIVE_ABOVE_FLOOR_DB, ACTIVE_MIN_DBFS + 121);
  for (let i = 0; i < levels.length; i++) out[i] = levels[i]! >= min ? 1 : 0;
  return out;
}

/**
 * The voice key that is the recorder, or null when the log cannot tell.
 *
 * For each voice, every hop its lines cover (times in seconds) is counted as the room's (the
 * microphone carried speech and the computer did not) or the far end's (the
 * computer carried speech). A voice is in the room when the room has at least
 * LOCAL_SHARE of its counted hops. Exactly one such voice is the recorder;
 * two or more (people sitting together on one call) and the log names nobody.
 */
export function recorderVoiceKey(lines: ReadonlyArray<{ key: string; start: number; end: number }>, levels: TrackLevels | null): string | null {
  if (!levels?.system) return null;
  const mic = activeHops(levels.mic);
  const sys = activeHops(levels.system);
  const hop = levels.hopS;
  if (sys.reduce((n, b) => n + b, 0) * hop < MIN_SYSTEM_S) return null;
  const tally = new Map<string, { room: number; far: number }>();
  for (const w of lines) {
    const t = tally.get(w.key) ?? { room: 0, far: 0 };
    tally.set(w.key, t);
    const last = Math.min(Math.ceil(w.end / hop), mic.length, sys.length);
    for (let i = Math.max(0, Math.floor(w.start / hop)); i < last; i++) {
      if (sys[i]) t.far++;
      else if (mic[i]) t.room++;
    }
  }
  const inRoom = [...tally].filter(([, t]) => (t.room + t.far) * hop >= MIN_VOICE_S && t.room / (t.room + t.far) >= LOCAL_SHARE);
  return inRoom.length === 1 ? inRoom[0]![0] : null;
}
