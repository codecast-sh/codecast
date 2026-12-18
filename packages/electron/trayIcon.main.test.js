const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { trayIconState } = require("./trayIcon");

function loadTray({ platform = process.platform } = {}) {
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  const traySource = source.slice(source.indexOf('const { trayIconState }'), source.indexOf("function buildAppMenu()"));
  const badgeSource = source.slice(source.indexOf('shellIpc.handle("set-badge-count"'), source.indexOf("// OS-wide seconds since last user input"));
  const handlers = new Map();
  const badges = [];
  const images = [];
  const trays = [];
  const context = vm.createContext({
    require, path, __dirname,
    process: { platform },
    tray: null,
    loadAgentDock: () => ({ enabled: false, minimized: false }),
    loadAgentBox: () => ({ enabled: false, x: null, y: null }),
    app: { getVersion: () => "test", setBadgeCount: n => badges.push(n) },
    shellIpc: { handle: (name, handler) => handlers.set(name, handler) },
    Menu: { buildFromTemplate: items => items },
    nativeImage: { createFromPath: file => ({ file, setTemplateImage(value) { this.template = value; } }) },
    Tray: class {
      constructor(image) { this.image = image; this.destroyed = false; trays.push(this); }
      isDestroyed() { return this.destroyed; }
      setImage(image) { this.image = image; images.push(image); }
      setToolTip(text) { this.tooltip = text; }
      setContextMenu(menu) { this.menu = menu; }
    },
  });
  vm.runInContext(traySource + "\n" + badgeSource, context);
  return { badges, images, trays, create: () => vm.runInContext("createTray()", context), report: n => handlers.get("set-badge-count")(null, n) };
}

test("badge reports update both native attention surfaces without redundant images", () => {
  const rig = loadTray();
  rig.create();
  const tray = rig.trays[0];
  rig.report(3);
  assert.deepEqual(rig.badges, [3]);
  assert.equal(path.basename(tray.image.file), trayIconState(3).file);
  assert.equal(tray.image.template, trayIconState(3).template);
  assert.equal(tray.tooltip, "Codecast · 3 sessions need input");
  rig.report(4);
  assert.equal(rig.images.length, 1);
  assert.equal(tray.tooltip, "Codecast · 4 sessions need input");
  rig.report(0);
  assert.equal(rig.images.length, 2);
  assert.equal(path.basename(tray.image.file), trayIconState(0).file);
  assert.equal(tray.tooltip, "Codecast");
  tray.destroyed = true;
  rig.report(2);
  assert.equal(rig.images.length, 2);
});

test("a badge report before tray creation survives until the tray exists", () => {
  const rig = loadTray();
  rig.report(2);
  rig.create();
  assert.equal(path.basename(rig.trays[0].image.file), trayIconState(2).file);
  assert.equal(rig.trays[0].tooltip, "Codecast · 2 sessions need input");
});

test("the tray offers a session from a screenshot only where the system has a region picker", () => {
  const labels = platform => {
    const rig = loadTray({ platform });
    rig.create();
    return rig.trays[0].menu.map(item => item.label).filter(Boolean);
  };
  assert.ok(labels("darwin").includes("New Session from Screenshot"));
  assert.ok(!labels("win32").includes("New Session from Screenshot"));
  // The agent box looks through the macOS window list; elsewhere it is not offered.
  assert.ok(labels("darwin").includes("Agent Box"));
  assert.ok(!labels("win32").includes("Agent Box"));
  assert.ok(labels("win32").includes("New Quick Session"));
});
