const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { harness } = require("./mainTestRig");

beforeEach(harness.setup);
afterEach(harness.teardown);

const CHORD = "Control+Alt+N";

// Press the newSession shortcut and let the palette paint its compose face.
function summonCompose(rig) {
  rig.shortcuts.get(CHORD)();
  const palette = rig.windows.find((w) => w.url?.endsWith("/palette"));
  palette.emit("ready-to-show");
  rig.handlers.get("palette-ready")(rig.event(palette.webContents), "compose");
  return palette;
}

function submit(rig, palette) {
  rig.handlers.get("compose-submit")(rig.event(palette.webContents), { navigate: false });
}

function loadWithChord() {
  const rig = harness.loadShell();
  rig.handlers.get("set-shortcut")(rig.event(), "newSession", CHORD);
  return rig;
}

test("Enter after summoning over a Codecast app window returns to that window, not app.hide()", () => {
  const rig = loadWithChord();
  rig.handlers.get("open-app-window")(rig.event(), "chat");
  const chat = rig.windows[rig.windows.length - 1];
  rig.focus.window = chat;

  const palette = summonCompose(rig);
  rig.focus.window = palette;
  submit(rig, palette);

  assert.equal(rig.electron.app.hides, 0);
  assert.ok(chat.did("focus").length > 0);
});

test("re-summoning while the palette is focused keeps the window it first opened over", () => {
  const rig = loadWithChord();
  rig.focus.window = rig.mainWindow;
  const palette = summonCompose(rig);
  rig.focus.window = palette;
  summonCompose(rig);
  const focusesBefore = rig.mainWindow.did("focus").length;
  submit(rig, palette);

  assert.equal(rig.electron.app.hides, 0);
  assert.equal(rig.mainWindow.did("focus").length, focusesBefore + 1);
});

test("Enter after summoning with Codecast in front but no window holding the keyboard returns to the window last worked in", () => {
  const rig = loadWithChord();
  rig.handlers.get("open-app-window")(rig.event(), "chat");
  const chat = rig.windows[rig.windows.length - 1];
  rig.mainWindow.show();
  rig.listeners.get("browser-window-focus")({}, chat);
  rig.listeners.get("browser-window-focus")({}, rig.mainWindow);
  rig.listeners.get("did-become-active")();
  rig.focus.window = null;

  const palette = summonCompose(rig);
  rig.focus.window = palette;
  const focusesBefore = rig.mainWindow.did("focus").length;
  submit(rig, palette);

  assert.equal(rig.electron.app.hides, 0);
  assert.equal(rig.mainWindow.did("focus").length, focusesBefore + 1);
});

test("Enter after summoning over another app steps out of Codecast", { skip: process.platform !== "darwin" }, () => {
  const rig = loadWithChord();
  rig.listeners.get("did-become-active")();
  rig.listeners.get("did-resign-active")();
  rig.focus.window = null;
  const palette = summonCompose(rig);
  rig.focus.window = palette;
  submit(rig, palette);

  assert.equal(rig.electron.app.hides, 1);
});

test("Enter after summoning with the agent dock holding the keyboard steps out: the dock never activates Codecast", { skip: process.platform !== "darwin" }, () => {
  const rig = loadWithChord();
  rig.handlers.get("app:agentDock.set")(rig.event(), { enabled: true });
  const dock = rig.windows.find((w) => w.options.type === "panel");
  rig.focus.window = dock;
  const palette = summonCompose(rig);
  rig.focus.window = palette;
  submit(rig, palette);

  assert.equal(rig.electron.app.hides, 1);
  assert.equal(dock.did("focus").length, 0);
});

test("the palette floats over fullscreen windows instead of taking a fullscreen space of its own", () => {
  const rig = loadWithChord();
  const palette = summonCompose(rig);

  assert.equal(palette.options.fullscreenable, false);
  if (process.platform === "darwin") assert.equal(palette.options.type, "panel");
  const [[on, opts]] = palette.did("setVisibleOnAllWorkspaces");
  assert.equal(on, true);
  assert.equal(opts.visibleOnFullScreen, true);
});

// A session from a screenshot. The picker itself is the system's
// (composeShot.test.js covers the policy); here, what the shell wires up.
test("the screenshot shortcut is unbound until the person binds it", { skip: process.platform !== "darwin" }, () => {
  const rig = harness.loadShell();
  const before = new Set(rig.shortcuts.keys());
  rig.handlers.get("set-shortcut")(rig.event(), "screenshotSession", "Control+Alt+4");
  assert.ok(!before.has("Control+Alt+4"));
  assert.ok(rig.shortcuts.has("Control+Alt+4"));
});

test("only the compose popup's own page can take a pending screenshot", async () => {
  const rig = harness.loadShell();
  rig.handlers.get("set-shortcut")(rig.event(), "newSession", CHORD);
  const palette = summonCompose(rig);
  const take = rig.handlers.get("app:compose.takeShot");
  assert.equal(await take(rig.event(rig.mainWindow.webContents)), null);
  // Nothing was framed, so its own page gets nothing either.
  assert.equal(await take(rig.event(palette.webContents)), null);
});
