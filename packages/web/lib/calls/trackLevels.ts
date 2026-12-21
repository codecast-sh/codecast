// How loud each of the recorder's inputs is, every 50 ms, for the whole
// recording.
//
// The recorder's audio file mixes the microphone with the computer's own
// audio, because one file is what a person listens to and what the server
// diarizes. This log keeps the two inputs apart: per input, one loudness byte
// per 50 ms hop, timed from the moment the audio file started. The server
// reads it against the diarized words to tell which voice came through the
// microphone alone, which is the person who recorded
// (packages/convex/convex/lib/trackLevels.ts reads the format written here).
//
// Levels, not audio: the log holds no words and could not be played back.
// An hour is 72,000 hops a track, about 200 KB uploaded beside the audio.

export const HOP_MS = 50;

/** dBFS to a byte: 0 is "no sample", 1 is -120 dBFS, 121 is 0 dBFS. */
export function levelByte(rms: number): number {
  if (!(rms > 0)) return 1;
  const db = 20 * Math.log10(rms);
  return Math.max(1, Math.min(121, Math.round(db + 121)));
}

export function rmsOf(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/** The upload's shape, which the server's parseTrackLevels reads. */
export type TrackLevelsFile = { v: 1; hop_ms: number; mic: string; system: string | null };

export function encodeTrackLevels(mic: Uint8Array, system: Uint8Array | null): TrackLevelsFile {
  return { v: 1, hop_ms: HOP_MS, mic: toBase64(mic), system: system ? toBase64(system) : null };
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A growable byte log written at hop indexes; unsampled hops stay 0. */
class HopLog {
  bytes = new Uint8Array(1200);
  length = 0;
  set(i: number, b: number) {
    if (i >= this.bytes.length) {
      const next = new Uint8Array(Math.max(i + 1, this.bytes.length * 2));
      next.set(this.bytes);
      this.bytes = next;
    }
    this.bytes[i] = b;
    this.length = Math.max(this.length, i + 1);
  }
  view(len: number): Uint8Array {
    const out = new Uint8Array(len);
    out.set(this.bytes.subarray(0, Math.min(len, this.length)));
    return out;
  }
}

export type TrackName = "mic" | "system";

export type TrackLevelLog = {
  /** Start (or move) an input's meter onto this track. */
  setTrack(name: TrackName, track: MediaStreamTrack): void;
  /** Stop listening to an input; hops from now on are unsampled. */
  dropTrack(name: TrackName): void;
  /** Stop and return the log, or null when the computer's audio was never
   *  heard (the log then names nobody, so there is nothing to upload). */
  finish(): TrackLevelsFile | null;
};

/**
 * Meter the recorder's inputs on `ctx` from `t0` (performance.now() at the
 * moment the audio file started). A timer samples each input's analyser
 * every hop; desktop windows run with background throttling off, so it keeps
 * time while the window is hidden.
 */
export function createTrackLevelLog(ctx: AudioContext, t0: number, now: () => number = () => performance.now()): TrackLevelLog {
  const meters = new Map<TrackName, { source: MediaStreamAudioSourceNode; analyser: AnalyserNode; buf: Float32Array<ArrayBuffer> }>();
  const logs: Record<TrackName, HopLog> = { mic: new HopLog(), system: new HopLog() };
  let systemHeard = false;
  let stopped = false;

  const tick = () => {
    const hop = Math.floor((now() - t0) / HOP_MS);
    if (hop < 0) return;
    for (const [name, m] of meters) {
      m.analyser.getFloatTimeDomainData(m.buf);
      logs[name].set(hop, levelByte(rmsOf(m.buf)));
    }
  };
  const timer = setInterval(tick, HOP_MS);

  function dropTrack(name: TrackName) {
    const m = meters.get(name);
    if (!m) return;
    meters.delete(name);
    try {
      m.source.disconnect();
    } catch {}
  }

  return {
    setTrack(name, track) {
      if (stopped) return;
      dropTrack(name);
      try {
        const source = ctx.createMediaStreamSource(new MediaStream([track]));
        const analyser = ctx.createAnalyser();
        // About one hop of audio at 48 kHz.
        analyser.fftSize = 2048;
        source.connect(analyser);
        meters.set(name, { source, analyser, buf: new Float32Array(analyser.fftSize) });
        if (name === "system") systemHeard = true;
      } catch {}
    },
    dropTrack,
    finish() {
      if (stopped) return null;
      stopped = true;
      clearInterval(timer);
      for (const name of [...meters.keys()]) dropTrack(name);
      if (!systemHeard) return null;
      const len = Math.max(logs.mic.length, logs.system.length);
      return encodeTrackLevels(logs.mic.view(len), logs.system.view(len));
    },
  };
}
