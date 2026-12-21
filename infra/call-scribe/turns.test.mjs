import test from "node:test";
import assert from "node:assert/strict";
import { turns } from "./turns.mjs";

function track() {
  const clips = [];
  const vad = turns((start, audio) => clips.push({ start, audio }));
  let now = 5000;
  function feed(ms, level) {
    for (let i = 0; i < ms; i += 10) vad.push(new Int16Array(240).fill(level), now += 10);
  }
  return { clips, feed, finish: () => vad.finish(now) };
}

test("one microphone sends a timed mono WAV, silent tracks send nothing", () => {
  const a = track(), b = track();
  a.feed(1000, 0);
  a.feed(800, 8000);
  a.feed(1400, 0);
  b.feed(3200, 0);
  assert.equal(b.clips.length, 0);
  assert.equal(a.clips.length, 1);
  const { start, audio } = a.clips[0];
  assert.equal(start, 5800);
  assert.equal(audio.readUInt32LE(24), 24000);
  assert.equal(audio.readUInt16LE(22), 1);
  assert.equal(audio.length, 44 + 1200 * 48);
  assert.equal(audio.readInt16LE(44 + 300 * 48), 8000);
});
test("a track ending before the silence threshold flushes its last words", () => {
  const mic = track();
  mic.feed(500, 0);
  mic.feed(500, 6000);
  mic.finish();
  assert.equal(mic.clips.length, 1);
  assert.equal(mic.clips[0].start, 5300);
});
