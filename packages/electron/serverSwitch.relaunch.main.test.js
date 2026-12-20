// Run: node --test packages/electron/serverSwitch.relaunch.main.test.js
//
// The two ends of a switch in the real main process: the restart does not wait
// forever on Chromium's cookie flush, and a dock click while the start-up
// clear runs does not open a second main window.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { harness } = require("./mainTestRig");

const A = "https://a.example.com";
const B = "https://b.example.com";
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

const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
function serverMenu(rig) {
  rig.handlers.get("set-menu-keys")(rig.event(), { keys: {}, claimed: [] });
  return rig.menus.at(-1)[0].submenu.find((item) => item.label === "Server").submenu;
}

test("a cookie flush that never answers does not hold the restart", async (t) => {
  const rig = harness.loadShell({ customServer: A, servers: { [B]: {} } }, { packaged: true });
  rig.electron.session.defaultSession.cookies.flushStore = () => new Promise(() => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  rig.dialogs.answer = 1;
  const click = serverMenu(rig).find((item) => item.label === B).click();
  await turns(20);
  assert.equal(rig.electron.app.relaunches, 0, "it waits on the flush for a while");
  t.mock.timers.tick(2000);
  await turns(20);
  assert.equal(rig.electron.app.relaunches, 1, "and then restarts anyway");
  assert.ok(rig.order.includes("exit:0"));
  await click;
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
