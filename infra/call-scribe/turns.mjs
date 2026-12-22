import { createEndpointer, samplesToMs, MIN_COMMIT_SAMPLES, ENDPOINTER_SAMPLE_RATE as rate } from "../../packages/shared/contracts/asrEndpointer.ts";

// Retain only the active utterance and a short lead-in. LiveKit can stop
// delivering frames while a microphone is muted, so time comes from the
// call clock, not the number of frames since the track appeared.
export function turns(send) {
  const vad = createEndpointer();
  const frames = [];
  const pad = rate / 5;
  let lastEnd = 0;
  function emit(start, end, clock) {
    const from = Math.max(lastEnd, start - pad);
    const to = Math.min(vad.position, end + pad);
    if (to - from < MIN_COMMIT_SAMPLES) return;
    const samples = new Int16Array(to - from);
    for (const frame of frames) {
      const left = Math.max(from, frame.at);
      const right = Math.min(to, frame.at + frame.data.length);
      if (left < right) samples.set(frame.data.subarray(left - frame.at, right - frame.at), left - from);
    }
    send(Math.max(0, Math.round(clock - samplesToMs(vad.position - from))), wav(samples));
    lastEnd = to;
  }
  return {
    push(data, clock) {
      frames.push({ at: vad.position, data: data.slice() });
      for (const event of vad.push(data)) if (event.type === "end") emit(event.start, event.end, clock);
      const keep = (vad.turnStart ?? vad.position) - pad;
      while (frames.length && frames[0].at + frames[0].data.length <= keep) frames.shift();
      return vad.speaking;
    },
    finish(clock) {
      if (vad.speaking && vad.turnStart !== null) emit(vad.turnStart, vad.position, clock);
    },
  };
}

function wav(samples) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(2 * rate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer)]);
}
