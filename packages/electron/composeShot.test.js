// Run: node --test packages/electron/composeShot.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createComposeShot } = require("./composeShot");

function rig(over = {}) {
  const calls = { show: 0, capture: 0 };
  let t = 1_000;
  const shot = createComposeShot({
    capture: async () => { calls.capture++; return "data:image/png;base64,AAAA"; },
    frontApp: async () => "Littlebird",
    show: () => { calls.show++; },
    now: () => t,
    ...over,
  });
  return { shot, calls, advance: (ms) => { t += ms; } };
}

test("a framed region opens the popup and is handed to its page once, with the front app", async () => {
  const { shot, calls } = rig();
  assert.equal(await shot.start(), true);
  assert.equal(calls.show, 1);
  assert.deepEqual(shot.take(), { image: "data:image/png;base64,AAAA", app: "Littlebird" });
  assert.equal(shot.take(), null);
});

test("Esc in the picker opens nothing and holds nothing", async () => {
  const { shot, calls } = rig({ capture: async () => null });
  assert.equal(await shot.start(), false);
  assert.equal(calls.show, 0);
  assert.equal(shot.take(), null);
});

test("a shot nobody took within a minute is not attached to a later, unrelated open", async () => {
  const { shot, advance } = rig();
  await shot.start();
  advance(60_001);
  assert.equal(shot.take(), null);
});

test("a second press while the picker is open does not start another", async () => {
  let release;
  const { shot, calls } = rig({ capture: () => { calls.capture++; return new Promise((r) => { release = r; }); } });
  const first = shot.start();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await shot.start(), false);
  release("data:image/png;base64,BBBB");
  assert.equal(await first, true);
  assert.equal(calls.capture, 1);
});

test("the front app failing to read does not stop the screenshot", async () => {
  const { shot } = rig({ frontApp: async () => { throw new Error("no lsappinfo"); } });
  assert.equal(await shot.start(), true);
  assert.deepEqual(shot.take(), { image: "data:image/png;base64,AAAA", app: null });
});

test("a picture the agent box took opens the popup once, marked as the person's own", () => {
  const { shot, calls } = rig();
  assert.equal(shot.hold({ image: "data:image/png;base64,BBBB", app: "Slack", personal: true }), true);
  assert.equal(calls.capture, 0);
  assert.equal(calls.show, 1);
  assert.deepEqual(shot.take(), { image: "data:image/png;base64,BBBB", app: "Slack", personal: true });
  assert.equal(shot.take(), null);
  assert.equal(shot.hold({ image: null }), false);
  assert.equal(calls.show, 1);
});
