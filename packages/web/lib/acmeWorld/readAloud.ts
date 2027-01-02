// The voice of Read aloud, for a shot of a reply being read: one minute of
// silence, so the app plays a real clip and shows what it shows while it
// reads, and the machine taking the picture says nothing. Mobile's Metro
// reaches this file, so imports stay relative.

import type { AcmePart } from "./parts";

const RATE = 8000;
const SECONDS = 60;

/** A silent 8-bit mono WAV. */
function silence(): ArrayBuffer {
  const samples = RATE * SECONDS;
  const wav = new Uint8Array(44 + samples).fill(128, 44);
  const view = new DataView(wav.buffer);
  const word = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  word(36, "data");
  view.setUint32(40, samples, true);
  return wav.buffer;
}

export const READ_ALOUD_PART: AcmePart = {
  name: "readAloud",
  answers: {
    "dictation:speakMessage": () => ({ ok: true, chunk: 0, chunks: 1, truncated: false, chars: 1, noted: false, mime: "audio/wav", audio: silence() }),
  },
};
