// Run: node --test packages/electron/customServer.main.test.js
//
// A self-hosted server chosen in settings.json gets what codecast.sh gets in
// an installed build (load URL, page IPC, in-app navigation, the preload's
// origin list) and a malformed value falls back to codecast.sh.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { harness } = require("./mainTestRig");

const FLAG = "CODECAST_CUSTOM_SERVER";
let savedUrl;
beforeEach(() => {
  harness.setup();
  savedUrl = process.env.CODECAST_URL;
  delete process.env.CODECAST_URL;
});
afterEach(() => {
  harness.teardown();
  delete process.env[FLAG];
  if (savedUrl !== undefined) process.env.CODECAST_URL = savedUrl;
});

function on(rig, url) {
  rig.mainWindow.url = url;
  rig.mainWindow.webContents.mainFrame.url = url;
}

function navigate(rig, url) {
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  rig.mainWindow.webContents.emit("will-navigate", event, url);
  return event.prevented;
}

test("an installed build loads the stored server and treats it as the app", () => {
  const rig = harness.loadShell({ customServer: "https://codecast.example.com" }, { packaged: true });
  assert.equal(rig.mainWindow.url, "https://codecast.example.com/inbox");
  assert.equal(process.env[FLAG], "https://codecast.example.com", "the preload is told the same thing");
  on(rig, "https://codecast.example.com/inbox");
  assert.equal(rig.handlers.get("get-app-version")(rig.event()), "0.0.0-test");
  assert.equal(navigate(rig, "https://codecast.example.com/settings"), false);
  for (const foreign of ["https://evil.codecast.example.com/", "http://codecast.example.com/", "https://codecast.example.com:8443/"]) {
    assert.equal(navigate(rig, foreign), true, foreign);
    on(rig, foreign);
    assert.equal(rig.handlers.get("get-app-version")(rig.event()), null, foreign);
  }
});

test("a malformed or non-https stored server falls back to codecast.sh", () => {
  for (const customServer of ["not a url", "http://codecast.example.com", "https://user:pw@codecast.example.com", 7, { url: "https://codecast.example.com" }]) {
    const rig = harness.loadShell({ customServer }, { packaged: true });
    assert.equal(rig.mainWindow.url, "https://codecast.sh/inbox", String(customServer));
    assert.equal(process.env[FLAG], undefined);
    assert.equal(navigate(rig, "https://codecast.example.com/inbox"), true);
    harness.teardown();
    harness.setup();
  }
});

test("CODECAST_URL wins over the stored server", () => {
  process.env.CODECAST_URL = "https://dev.example.com";
  const rig = harness.loadShell({ customServer: "https://codecast.example.com" }, { packaged: true });
  assert.equal(rig.mainWindow.url, "https://dev.example.com/inbox");
  assert.equal(process.env[FLAG], undefined);
  assert.equal(navigate(rig, "https://codecast.example.com/inbox"), true);
});

test("a flag inherited across a relaunch is dropped when settings no longer name a server", () => {
  process.env[FLAG] = "https://codecast.example.com";
  harness.loadShell({}, { packaged: true });
  assert.equal(process.env[FLAG], undefined);
});
