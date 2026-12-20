// Run: node --test packages/electron/serverSwitch.main.test.js
//
// Codecast > Server in the real main process: the menu lists codecast.sh and
// the confirmed servers, picking one relaunches into it, and a server that is
// only in the list gets nothing until a relaunch loads it.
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

function serverMenu(rig) {
  rig.handlers.get("set-menu-keys")(rig.event(), { keys: {}, claimed: [] });
  const app = rig.menus.at(-1)[0];
  return app.submenu.find((item) => item.label === "Server").submenu;
}

test("the menu lists codecast.sh and every confirmed server, with the loaded one picked", () => {
  const rig = harness.loadShell({ customServer: A, servers: { [B]: {} } }, { packaged: true });
  const menu = serverMenu(rig);
  const radios = menu.filter((item) => item.type === "radio");
  assert.deepEqual(radios.map((item) => [item.label, item.checked]), [["codecast.sh", false], [B, false], [A, true]]);
  assert.deepEqual(menu.filter((item) => item.label === "Add Server…").length, 1);
  assert.deepEqual(menu.find((item) => item.label === "Remove Server").submenu.map((item) => item.label), [B, A]);
});

test("codecast.sh is the picked one with no server, and Remove Server is absent with none to remove", () => {
  const menu = serverMenu(harness.loadShell({}, { packaged: true }));
  assert.deepEqual(menu.filter((item) => item.type === "radio").map((item) => [item.label, item.checked]), [["codecast.sh", true]]);
  assert.equal(menu.some((item) => item.label === "Remove Server"), false);
});

test("picking a confirmed server confirms, stores it, relaunches, and signs out of nothing", async () => {
  const rig = harness.loadShell({ customServer: A, servers: { [B]: {} } }, { packaged: true });
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === B).click();
  assert.match(rig.dialogs.boxes[0].message, /b\.example\.com/);
  const saved = harness.readSettings();
  assert.equal(saved.customServer, B);
  assert.deepEqual(Object.keys(saved.servers).sort(), [A, B]);
  assert.equal(rig.electron.app.relaunches, 1);
  assert.deepEqual(rig.cleared, []);
});

test("declining leaves the settings and the run alone", async () => {
  const rig = harness.loadShell({ customServer: A, servers: { [B]: {} } }, { packaged: true });
  rig.dialogs.answer = 0;
  await serverMenu(rig).find((item) => item.label === B).click();
  assert.equal(harness.readSettings().customServer, A);
  assert.equal(rig.electron.app.relaunches, 0);
});

test("removing a server clears that server's storage only, and the run keeps its own", async () => {
  const rig = harness.loadShell({ customServer: A, servers: { [B]: {} } }, { packaged: true });
  rig.dialogs.answer = 1;
  const remove = serverMenu(rig).find((item) => item.label === "Remove Server");
  await remove.submenu.find((item) => item.label === B).click();
  assert.deepEqual(rig.cleared, [B]);
  assert.deepEqual(Object.keys(harness.readSettings().servers), [A]);
  assert.equal(rig.electron.app.relaunches, 0);
  assert.deepEqual(serverMenu(rig).filter((item) => item.type === "radio").map((item) => item.label), ["codecast.sh", A]);
});

test("a confirmed server this run does not load is not the app: no bridge, no page IPC, no navigation", () => {
  const rig = harness.loadShell({ customServer: A, servers: { [B]: {} } }, { packaged: true });
  assert.equal(rig.mainWindow.url, `${A}/inbox`);
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  rig.mainWindow.webContents.emit("will-navigate", event, `${B}/inbox`);
  assert.equal(event.prevented, true);
  rig.mainWindow.url = `${B}/inbox`;
  rig.mainWindow.webContents.mainFrame.url = `${B}/inbox`;
  assert.equal(rig.handlers.get("get-app-version")(rig.event()), null);
});

test("with CODECAST_URL set, picking a server does not change settings", async () => {
  process.env.CODECAST_URL = "https://dev.example.com";
  const rig = harness.loadShell({ servers: { [B]: {} } }, { packaged: true });
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === B).click();
  assert.match(rig.dialogs.boxes[0].detail, /CODECAST_URL/);
  assert.equal(harness.readSettings().customServer, undefined);
  assert.equal(rig.electron.app.relaunches, 0);
});

test("with CODECAST_URL set the menu ticks that address, which no click can change, and not codecast.sh", () => {
  process.env.CODECAST_URL = "https://dev.example.com";
  const menu = serverMenu(harness.loadShell({ servers: { [B]: {} } }, { packaged: true }));
  const radios = menu.filter((item) => item.type === "radio");
  assert.deepEqual(radios.map((item) => [item.label, item.checked]), [["codecast.sh", false], ["https://dev.example.com", true], [B, false]]);
  assert.equal(radios[1].enabled, false);
});

const LOCAL = "https://local.codecast.sh";
const onLocal = (extra = {}) => ({ env: "local", localDev: true, servers: { [B]: {} }, ...extra });

test("on the local dev site the menu ticks that site, not codecast.sh", () => {
  const menu = serverMenu(harness.loadShell(onLocal(), { packaged: true }));
  const radios = menu.filter((item) => item.type === "radio");
  assert.deepEqual(radios.map((item) => [item.label, item.checked]), [["codecast.sh", false], [LOCAL, true], [B, false]]);
  assert.equal(radios[1].enabled, false);
});

test("picking a server from the local dev site goes there, because the saved local choice is cleared", async () => {
  const rig = harness.loadShell(onLocal(), { packaged: true });
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === B).click();
  assert.match(rig.dialogs.boxes[0].detail, /local\.codecast\.sh/);
  const saved = harness.readSettings();
  assert.equal(saved.customServer, B);
  assert.equal(saved.env, undefined);
  assert.equal(rig.electron.app.relaunches, 1);
  harness.teardown();
  harness.setup();
  const next = harness.loadShell(saved, { packaged: true });
  assert.equal(next.mainWindow.url, `${B}/inbox`, "the next run loads it, not the local site");
  assert.deepEqual(serverMenu(next).filter((item) => item.type === "radio").map((item) => [item.label, item.checked]), [["codecast.sh", false], [B, true]]);
});

test("picking codecast.sh from the local dev site relaunches onto it", async () => {
  const rig = harness.loadShell(onLocal(), { packaged: true });
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === "codecast.sh").click();
  assert.equal(harness.readSettings().env, undefined);
  assert.equal(rig.electron.app.relaunches, 1);
});
