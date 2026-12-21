// Run: node --test packages/electron/serverSwitch.pending.main.test.js
//
// Removing the server this run loads, in the real main process. Its page is
// still running when the person presses Remove, and a token refresh, a Dexie
// write, a service worker or a Set-Cookie can write its storage again after
// any clear made in that run, so the clear waits for the next start: Remove
// records it in settings.json, the app relaunches, and the clear runs in
// whenReady before any window loads. `profile` stands in for the profile
// directory that outlives the process (mainTestRig.js).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { harness } = require("./mainTestRig");

const HOST = "https://host.example.com";
const STAGING = "https://staging.corp.com";
const CONVEX = "https://convex.example.com";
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

const settingsHost = () => ({ customServer: HOST, customServerAccess: { origin: HOST, convex: CONVEX, headers: [] }, servers: { [STAGING]: {} } });
const cookie = (name, domain, hostOnly, path = "/") => ({ name, domain, hostOnly, path });
const rows = (profile) => profile.storage.map((r) => `${r.origin} ${r.type}`).sort();
const names = (profile) => profile.jar.map((c) => c.name).sort();

function serverMenu(rig) {
  rig.handlers.get("set-menu-keys")(rig.event(), { keys: {}, claimed: [] });
  return rig.menus.at(-1)[0].submenu.find((item) => item.label === "Server").submenu;
}
async function remove(rig, origin) {
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === "Remove Server").submenu.find((item) => item.label === origin).click();
}
/** Add Server… with `address` typed into its window, and the confirm answered as `rig.dialogs.answer` says. */
async function add(rig, address) {
  const before = rig.windows.length;
  const done = serverMenu(rig).find((item) => item.label === "Add Server…").click();
  await new Promise((resolve) => setImmediate(resolve));
  rig.windows[before].emit("page-title-updated", { preventDefault() {} }, `answer:set:${encodeURIComponent(address)}`);
  await done;
}
/** The process ends and starts again on what it saved, over the same profile. */
async function restart(profile, { clear } = {}) {
  const saved = harness.readSettings();
  harness.teardown();
  harness.setup();
  const rig = harness.loadShell(saved, { packaged: true, profile });
  // `clear` gets the real clear as its second argument, to stand in front of it.
  if (clear) {
    const real = rig.electron.session.defaultSession.clearStorageData;
    rig.electron.session.defaultSession.clearStorageData = (opts) => clear(opts, real);
  }
  await rig.ready();
  return rig;
}

test("a page that writes after Remove cannot leave its storage behind: the clear runs at the next start", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }, { origin: CONVEX, type: "localstorage" }] };
  const rig = harness.loadShell(settingsHost(), { packaged: true, profile });
  // Its token refresh, Dexie write and Set-Cookie land just before the process is gone, and the exit flushes them to disk.
  rig.hooks.onExit = () => {
    profile.storage.push({ origin: HOST, type: "localstorage" });
    profile.jar.push(cookie("refreshed", "host.example.com", true));
  };
  await remove(rig, HOST);
  assert.deepEqual(rig.clears, [], "nothing is cleared while that page still runs");
  assert.equal(rig.electron.app.relaunches, 1);
  assert.ok(harness.readSettings().pendingClear, "the clear is recorded for the next start");
  assert.equal(harness.readSettings().customServer, undefined);

  const next = await restart(profile);
  assert.deepEqual(rows(profile), [], "its web origin and its Convex origin are clean");
  assert.deepEqual(names(profile), [], "so is the cookie its page set on the way out");
  assert.equal(harness.readSettings().pendingClear, undefined, "and the record is gone once the clear went through");
  assert.ok(next.menus.length > 0, "the app started after it");
});

test("the clear is done before any window loads", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }] };
  const rig = harness.loadShell(settingsHost(), { packaged: true, profile });
  await remove(rig, HOST);
  const saved = harness.readSettings();
  harness.teardown();
  harness.setup();
  const next = harness.loadShell(saved, { packaged: true, profile });
  const before = next.windows.length;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const asked = [];
  next.electron.session.defaultSession.clearStorageData = async (opts) => { asked.push(opts.origin); await gate; };
  await next.ready();
  assert.deepEqual(asked, [HOST], "the clear began at once");
  assert.equal(next.windows.length, before, "and no window loads while it runs");
  assert.equal(next.menus.length, 0);
  // ready() again only so the timers the startup then makes are the rig's to stop.
  release();
  await next.ready();
  assert.ok(next.windows.length > before, "the windows come once it is done");
});

test("a clear that fails at the start keeps its record, does not hold the app back, and runs again at the next one", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }] };
  const rig = harness.loadShell(settingsHost(), { packaged: true, profile });
  await remove(rig, HOST);
  const failing = await restart(profile, { clear: async () => { throw new Error("storage busy"); } });
  assert.ok(failing.menus.length > 0, "the app starts without waiting on a clear that cannot finish");
  assert.equal(harness.readSettings().pendingClear.length, 1, "the record waits");
  assert.deepEqual(rows(profile), [`${HOST} indexdb`]);
  await restart(profile);
  assert.deepEqual(rows(profile), []);
  assert.equal(harness.readSettings().pendingClear, undefined);
});

test("clears that wait are merged, and all of them settle at the next start", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }, { origin: STAGING, type: "indexdb" }] };
  const rig = harness.loadShell({ ...settingsHost(), servers: { [STAGING]: {} } }, { packaged: true, profile });
  // The first Remove cannot clear the one that is not loaded: its record waits as well.
  rig.electron.session.defaultSession.clearStorageData = async () => { throw new Error("busy"); };
  await remove(rig, STAGING);
  assert.equal(rig.dialogs.boxes.at(-1).type, "warning", "the person is told");
  assert.match(rig.dialogs.boxes.at(-1).message, /staging\.corp\.com/);
  assert.deepEqual(harness.readSettings().pendingClear.map((r) => r.origins), [[STAGING]]);
  assert.deepEqual(Object.keys(harness.readSettings().servers), [HOST], "though it has left the list");

  await remove(rig, HOST);
  assert.deepEqual(harness.readSettings().pendingClear.map((r) => r.origins), [[STAGING], [HOST, CONVEX]], "merged, never overwritten");

  // The settings file is all that carries them over.
  await restart(profile);
  assert.deepEqual(rows(profile), []);
  assert.equal(harness.readSettings().pendingClear, undefined);
});

test("removing a server that is not loaded clears right away and leaves nothing waiting", async () => {
  const profile = { jar: [cookie("staging-session", "staging.corp.com", true)], storage: [{ origin: STAGING, type: "localstorage" }] };
  const rig = harness.loadShell(settingsHost(), { packaged: true, profile });
  await remove(rig, STAGING);
  assert.deepEqual(rows(profile), []);
  assert.deepEqual(names(profile), []);
  assert.equal(harness.readSettings().pendingClear, undefined);
  assert.equal(rig.electron.app.relaunches, 0);
});

const failing = (broken) => async (opts, real) => {
  if (broken.on) throw new Error("storage busy");
  return real(opts);
};
const waitingRecord = () => harness.readSettings().pendingClear;
// A removal whose clear failed at the next start: the record still waits, and the server is off the list.
async function removedAndStuck(profile, broken) {
  const rig = harness.loadShell(settingsHost(), { packaged: true, profile });
  await remove(rig, HOST);
  const stuck = await restart(profile, { clear: failing(broken) });
  assert.equal(waitingRecord().length, 1);
  return stuck;
}

test("adding a server back settles its waiting clear first, so it starts from nothing and keeps what it signs in to", async () => {
  const profile = { jar: [cookie("old", "host.example.com", true)], storage: [{ origin: HOST, type: "indexdb" }, { origin: CONVEX, type: "localstorage" }] };
  const broken = { on: true };
  const stuck = await removedAndStuck(profile, broken);
  broken.on = false;
  stuck.dialogs.answer = 1;
  await add(stuck, HOST);
  assert.deepEqual(rows(profile), [], "what the removed server left is gone before it is loaded again");
  assert.deepEqual(names(profile), []);
  assert.equal(harness.readSettings().customServer, HOST);
  assert.equal(waitingRecord(), undefined);
  assert.equal(stuck.electron.app.relaunches, 1);

  profile.storage.push({ origin: HOST, type: "localstorage" });
  await restart(profile);
  assert.deepEqual(rows(profile), [`${HOST} localstorage`], "the new sign-in survives the start");
});

test("adding a server back stops when its waiting clear cannot finish, and says so", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }] };
  const stuck = await removedAndStuck(profile, { on: true });
  stuck.dialogs.answer = 1;
  await add(stuck, HOST);
  assert.equal(stuck.electron.app.relaunches, 0, "no switch");
  assert.equal(harness.readSettings().customServer, undefined);
  assert.equal(waitingRecord().length, 1, "the record still waits");
  const box = stuck.dialogs.boxes.at(-1);
  assert.equal(box.type, "warning");
  assert.match(box.message, /host\.example\.com/);
});

test("a removed server's record waits through a start with CODECAST_URL naming it and clears at the next start without it", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }] };
  const rig = harness.loadShell(settingsHost(), { packaged: true, profile });
  await remove(rig, HOST);
  process.env.CODECAST_URL = HOST;
  const pinned = await restart(profile);
  delete process.env.CODECAST_URL;
  assert.deepEqual(pinned.clears.filter((opts) => opts.origin === HOST), [], "this run loads it, so its storage is not touched");
  assert.deepEqual(rows(profile), [`${HOST} indexdb`]);
  assert.deepEqual(harness.readSettings().pendingClear?.map((record) => record.origins), [[HOST, CONVEX]], "the record stays");
  await restart(profile);
  assert.deepEqual(rows(profile), [], "cleared once a start no longer loads it");
  assert.equal(harness.readSettings().pendingClear, undefined);
});

test("a server listed again with a record still waiting keeps its sign-in at the next start", async () => {
  const profile = { jar: [], storage: [{ origin: HOST, type: "indexdb" }] };
  await removedAndStuck(profile, { on: true });
  // Listed again by a switch that did not settle first, and signed in.
  const saved = harness.readSettings();
  fs.writeFileSync(path.join(harness.userData, "settings.json"), JSON.stringify({ ...saved, customServer: HOST, servers: { ...saved.servers } }));
  profile.storage.push({ origin: HOST, type: "localstorage" });
  const next = await restart(profile);
  assert.deepEqual(next.clears.filter((opts) => opts.origin === HOST), [], "its storage is not touched");
  assert.ok(rows(profile).includes(`${HOST} localstorage`), "still signed in");
  assert.equal(waitingRecord(), undefined, "and the record is gone");
});

test("a server added after the failure on the removed host keeps the cookies it shares", async () => {
  const profile = { jar: [cookie("shared", "host.example.com", true)], storage: [{ origin: HOST, type: "indexdb" }] };
  await removedAndStuck(profile, { on: true });
  const other = `${HOST}:8443`;
  const saved = harness.readSettings();
  fs.writeFileSync(path.join(harness.userData, "settings.json"), JSON.stringify({ ...saved, servers: { ...saved.servers, [other]: {} } }));
  await restart(profile);
  assert.deepEqual(rows(profile), [], "the removed origin's storage goes");
  assert.deepEqual(names(profile), ["shared"], "but a cookie its host shares with the new server stays");
});
