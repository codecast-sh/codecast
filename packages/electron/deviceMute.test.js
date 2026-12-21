// Run: node --test packages/electron/deviceMute.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDeviceMute } = require("./deviceMute");

function fakeContents() {
  return { muted: null, destroyed: false, isDestroyed() { return this.destroyed; }, setAudioMuted(v) { this.muted = v; } };
}

function rig(initial = {}) {
  let stored = { ...initial };
  const contents = [fakeContents(), fakeContents()];
  const sent = [];
  const mute = createDeviceMute({
    settings: { load: () => stored, update: (patch) => { stored = { ...stored, ...patch }; } },
    allWebContents: () => contents,
    broadcast: (channel, value) => sent.push([channel, value]),
  });
  return { mute, contents, sent, stored: () => stored };
}

test("off unless this machine's settings say otherwise", () => {
  assert.equal(rig().mute.isMuted(), false);
  assert.equal(rig({ deviceMuted: true }).mute.isMuted(), true);
});

test("muting writes this machine's settings, mutes every webContents and tells every window", () => {
  const r = rig();
  assert.equal(r.mute.set(true), true);
  assert.equal(r.stored().deviceMuted, true);
  assert.deepEqual(r.contents.map((c) => c.muted), [true, true]);
  assert.deepEqual(r.sent, [["device-muted-changed", true]]);

  r.mute.set(false);
  assert.deepEqual(r.contents.map((c) => c.muted), [false, false]);
  assert.deepEqual(r.sent.at(-1), ["device-muted-changed", false]);
});

test("a webContents created later starts muted, and a destroyed one is skipped", () => {
  const r = rig({ deviceMuted: true });
  const late = fakeContents();
  r.mute.apply(late);
  assert.equal(late.muted, true);
  r.contents[0].destroyed = true;
  r.mute.set(false);
  assert.equal(r.contents[0].muted, null);
  assert.equal(r.contents[1].muted, false);
});
