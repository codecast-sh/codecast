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

import { lease, sendTurn } from "./recovery.mjs";

test("a transient error preserves the turn and subsequent turns in order", async () => {
  const attempts = [];
  for (const seq of [1, 2, 3]) await sendTurn(() => {
    attempts.push(seq);
    if (attempts.length === 1) throw Error("500");
  }, () => false, async () => {});
  assert.deepEqual(attempts, [1, 1, 2, 3]);
});

test("retries survive a deploy but stop after a minute or loss of the lease", async () => {
  let elapsed = 0;
  const wait = async ms => { elapsed += ms; };
  const now = () => elapsed;
  const send = () => {
    if (elapsed < 3000) throw Error("503");
    return true;
  };
  assert.equal(await sendTurn(send, () => false, wait, now), true);
  assert.ok(elapsed >= 3000 && elapsed < 7000);
  elapsed = 0;
  await assert.rejects(sendTurn(() => { throw Error("429"); }, () => false, wait, now), /429/);
  assert.equal(elapsed, 60000);
  elapsed = 0;
  const attempts = [];
  await sendTurn(() => { attempts.push(elapsed); throw Error("503"); }, () => elapsed >= 1000, wait, now);
  assert.deepEqual(attempts, [0, 400]);
});

test("a missed poll keeps the call until its last confirmed lease expires", () => {
  let stopped = false;
  const timers = new Map();
  const clock = lease(() => { stopped = true; }, {
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
    clearTimeout(id) { timers.delete(id); },
  });
  clock.renew(12000, 500);
  clock.renew(8000, 100);
  assert.deepEqual([...timers.keys()], [7900]);
  assert.equal(stopped, false);
  timers.get(7900)();
  assert.equal(stopped, true);
});

test("a forced cut skips final audio under 100 ms and keeps exactly 100 ms", () => {
  for (const tail of [0, 20, 50, 90, 100]) {
    const mic = track();
    for (let ms = 0; ms < 21000 && !mic.clips.length; ms += 10) mic.feed(10, ms % 500 < 150 ? 0 : 6000);
    assert.equal(mic.clips.length, 1);
    mic.feed(tail, 6000);
    mic.finish();
    assert.equal(mic.clips.length, tail < 100 ? 1 : 2, `tail of ${tail} ms`);
    if (tail === 100) assert.equal(mic.clips[1].audio.length, 44 + 100 * 48);
  }
});
