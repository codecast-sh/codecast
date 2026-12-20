// Run: node --test packages/electron/serverSwitch.relaunch.main.test.js
//
// A dock click while the start-up clear runs does not open a second main
// window, in the real main process.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { harness } = require("./mainTestRig");

const A = "https://a.example.com";
let savedUrl;
beforeEach(() => {
  harness.setup();
  savedUrl = process.env.CODECAST_URL;
  delete process.env.CODECAST_URL;
});
afterEach(() => {
  harness.teardown();
  delete process.env.CODECAST_CUSTOM_SERVER;
  if (savedUrl !== undefined) process.env.CODECAST_URL = savedUrl;
});


test("a dock click while the start-up clear runs opens no window: the start-up opens the one", async () => {
  const profile = { jar: [], storage: [{ origin: A, type: "indexdb" }] };
  const rig = harness.loadShell({ pendingClear: [{ origins: [A], keepHosts: [] }] }, { packaged: true, profile });
  rig.mainWindow.destroy();
  const open = () => rig.windows.filter((w) => !w.destroyed && w.url === "https://codecast.sh/inbox").length;
  assert.equal(open(), 0);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  rig.electron.session.defaultSession.clearStorageData = async () => { await gate; };
  await rig.ready();
  rig.listeners.get("activate")();
  assert.equal(open(), 0, "the clear is still running");
  release();
  await rig.ready();
  assert.equal(open(), 1, "one main window");
});
