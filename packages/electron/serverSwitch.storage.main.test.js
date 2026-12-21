// Run: node --test packages/electron/serverSwitch.storage.main.test.js
//
// What removing a server takes out of Chromium's storage, and what a switch
// leaves behind, in the real main process (mainTestRig.js stands in for
// Electron and keeps cookies and storage rows the way Chromium's origin filter
// does: a cookie goes when it would be sent to the URL, whatever its port or
// whether its domain is a parent's).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { harness } = require("./mainTestRig");
const { createVault, sealAccess } = require("./accessHeaders");

const CODECAST = "https://codecast.corp.com";
const STAGING = "https://staging.corp.com";
const HOST = "https://host.example.com";
const HOST_8443 = "https://host.example.com:8443";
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

function menuOf(rig) {
  rig.handlers.get("set-menu-keys")(rig.event(), { keys: {}, claimed: [] });
  return rig.menus.at(-1)[0].submenu;
}
const serverMenu = (rig) => menuOf(rig).find((item) => item.label === "Server").submenu;
const cookie = (name, domain, hostOnly, path = "/") => ({ name, domain, hostOnly, path });
const names = (rig) => rig.jar.map((c) => c.name).sort();
const rows = (rig) => rig.storage.map((r) => `${r.origin} ${r.type}`).sort();

async function remove(rig, origin) {
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === "Remove Server").submenu.find((item) => item.label === origin).click();
}

test("removing a server keeps the cookies another server shares through the parent domain", async () => {
  const rig = harness.loadShell({ customServer: CODECAST, servers: { [STAGING]: {} } }, { packaged: true });
  rig.jar.push(
    cookie("staging-session", "staging.corp.com", true),
    cookie("codecast-session", "codecast.corp.com", true),
    cookie("corp-sso", ".corp.com", false),
  );
  rig.storage.push({ origin: STAGING, type: "localstorage" }, { origin: CODECAST, type: "localstorage" });
  await remove(rig, STAGING);
  assert.deepEqual(names(rig), ["codecast-session", "corp-sso"], "only the removed server's own host-only cookie goes");
  assert.deepEqual(rows(rig), [`${CODECAST} localstorage`]);
});

test("a host-only cookie that shares its name with the Domain= one stays while a subdomain server stays", async () => {
  const API = "https://api.host.example.com";
  const rig = harness.loadShell({ customServer: API, servers: { [HOST]: {} } }, { packaged: true });
  rig.jar.push(cookie("sid", "host.example.com", true), cookie("sid", ".host.example.com", false), cookie("gone", "host.example.com", true));
  await remove(rig, HOST);
  assert.deepEqual(rig.jar.map((c) => `${c.name}${c.hostOnly ? " host-only" : " domain"}`).sort(), ["sid domain", "sid host-only"], "remove(url, name) would take the Domain= one the subdomain is sent");
});

test("removing a server never asks Chromium's origin filter to take cookies", async () => {
  const rig = harness.loadShell({ customServer: CODECAST, servers: { [STAGING]: {} } }, { packaged: true });
  await remove(rig, STAGING);
  assert.equal(rig.clears.length, 1);
  assert.equal(rig.clears[0].origin, STAGING);
  assert.ok(Array.isArray(rig.clears[0].storages) && rig.clears[0].storages.length > 0);
  assert.equal(rig.clears[0].storages.includes("cookies"), false);
  for (const type of ["filesystem", "indexdb", "localstorage", "serviceworkers", "cachestorage"]) assert.ok(rig.clears[0].storages.includes(type), type);
});

test("two servers on one host and different ports: removing one leaves the other's cookies and storage", async () => {
  const rig = harness.loadShell({ customServer: HOST, servers: { [HOST_8443]: {} } }, { packaged: true });
  rig.jar.push(cookie("host-session", "host.example.com", true));
  rig.storage.push({ origin: HOST, type: "indexdb" }, { origin: HOST_8443, type: "indexdb" }, { origin: HOST_8443, type: "localstorage" });
  await remove(rig, HOST_8443);
  assert.deepEqual(names(rig), ["host-session"], "cookies ignore the port, so they belong to both");
  assert.deepEqual(rows(rig), [`${HOST} indexdb`], "per-origin storage is exact, so the removed port's goes");
});

test("removing the server on the shared host from the other side keeps the cookies too", async () => {
  const rig = harness.loadShell({ customServer: HOST_8443, servers: { [HOST]: {} } }, { packaged: true });
  rig.jar.push(cookie("host-session", "host.example.com", true));
  await remove(rig, HOST);
  assert.deepEqual(names(rig), ["host-session"]);
});

test("a host-only cookie with the same name as a parent-domain one is left, since removing it would take the parent's", async () => {
  const rig = harness.loadShell({ customServer: CODECAST, servers: { [STAGING]: {} } }, { packaged: true });
  rig.jar.push(cookie("sid", "staging.corp.com", true), cookie("sid", ".corp.com", false), cookie("only-staging", "staging.corp.com", true, "/api"));
  await remove(rig, STAGING);
  assert.deepEqual(rig.jar.map((c) => `${c.name} ${c.domain}`).sort(), ["sid .corp.com", "sid staging.corp.com"]);
});

test("a removed server's Convex origin is spared when another server or its Convex uses it", async () => {
  const convex = "https://convex.corp.com";
  const own = "https://convex.staging-only.com";
  const book = {
    [STAGING]: { access: { origin: STAGING, convex, headers: [] } },
  };
  const rig = harness.loadShell({ customServer: CODECAST, customServerAccess: { origin: CODECAST, convex, headers: [] }, servers: book }, { packaged: true });
  rig.jar.push(cookie("convex-session", "convex.corp.com", true));
  rig.storage.push({ origin: convex, type: "localstorage" });
  await remove(rig, STAGING);
  assert.deepEqual(rig.clears.map((c) => c.origin), [STAGING], "the shared Convex origin is not cleared");
  assert.deepEqual(names(rig), ["convex-session"]);
  assert.deepEqual(rows(rig), [`${convex} localstorage`]);
  // A Convex origin nobody else uses still goes with its server.
  const alone = harness.loadShell({ customServer: CODECAST, servers: { [STAGING]: { access: { origin: STAGING, convex: own, headers: [] } } } }, { packaged: true });
  alone.jar.push(cookie("own-session", "convex.staging-only.com", true));
  await remove(alone, STAGING);
  assert.deepEqual(alone.clears.map((c) => c.origin), [STAGING, own]);
  assert.deepEqual(names(alone), []);
});

test("a cookie set with Domain= the removed host goes too, one for a parent domain stays", async () => {
  const rig = harness.loadShell({ customServer: CODECAST, servers: { [STAGING]: {} } }, { packaged: true });
  rig.jar.push(
    cookie("proxy-session", ".staging.corp.com", false),
    cookie("corp-sso", ".corp.com", false),
    cookie("codecast-session", "codecast.corp.com", true),
    cookie("host-only", "staging.corp.com", true),
    cookie("sub-session", ".api.staging.corp.com", false),
  );
  await remove(rig, STAGING);
  assert.deepEqual(names(rig), ["codecast-session", "corp-sso", "sub-session"], "the proxy's cookie signs the removed server out, a subdomain's own is not its");
});

test("a Domain= cookie stays while another server sits on a subdomain it is sent to", async () => {
  const API = "https://api.staging.corp.com";
  const rig = harness.loadShell({ customServer: API, servers: { [STAGING]: {} } }, { packaged: true });
  rig.jar.push(cookie("proxy-session", ".staging.corp.com", false), cookie("host-only", "staging.corp.com", true));
  await remove(rig, STAGING);
  assert.deepEqual(names(rig), ["proxy-session"], "the api server still needs it, the host-only one goes");
});

test("a Domain= cookie with the name of a parent domain's is left, since removing it would take the parent's", async () => {
  const rig = harness.loadShell({ customServer: CODECAST, servers: { [STAGING]: {} } }, { packaged: true });
  rig.jar.push(cookie("sid", ".staging.corp.com", false), cookie("sid", ".corp.com", false), cookie("other", ".staging.corp.com", false));
  await remove(rig, STAGING);
  assert.deepEqual(rig.jar.map((c) => `${c.name} ${c.domain}`).sort(), ["sid .corp.com", "sid .staging.corp.com"]);
});

test("codecast.sh's own cookies survive removing a server that shares its parent domain", async () => {
  const rig = harness.loadShell({ customServer: CODECAST, servers: { "https://staging.codecast.sh": {} } }, { packaged: true });
  rig.jar.push(cookie("prod-session", "codecast.sh", true), cookie("staging-session", "staging.codecast.sh", true), cookie("parent", ".codecast.sh", false));
  await remove(rig, "https://staging.codecast.sh");
  assert.deepEqual(names(rig), ["parent", "prod-session"]);
});

// Every path that restarts the app flushes first: app.exit skips before-quit, and Chromium writes web storage lazily.
const settingsA = () => ({ customServer: HOST, customServerAccess: { origin: HOST, convex: "https://convex.example.com", headers: [] }, customServerCert: { origin: HOST, identities: { [HOST]: { fingerprint: "sha256/a", subject: "a", issuer: "ca" } } }, servers: { [STAGING]: {} } });
const relaunchOrder = (rig) => rig.order.filter((step) => step === "flush" || step === "flushCookies" || step === "relaunch" || step.startsWith("exit"));

test("switching servers flushes storage before it exits", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  rig.dialogs.answer = 1;
  await serverMenu(rig).find((item) => item.label === STAGING).click();
  assert.deepEqual(relaunchOrder(rig), ["flush", "flushCookies", "relaunch", "exit:0"]);
});

test("removing the loaded server flushes storage before it exits", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  await remove(rig, HOST);
  assert.deepEqual(relaunchOrder(rig), ["flush", "flushCookies", "relaunch", "exit:0"]);
});

test("saving access headers flushes storage before it exits", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  const edit = menuOf(rig).find((item) => item.label === "Access Headers…").click();
  const win = rig.windows.at(-1);
  // Emptying the Convex address is a change that needs no confirmation: the form's answer is all it takes.
  const form = encodeURIComponent(JSON.stringify({ rows: [], convex: "" }));
  win.webContents.emit("will-navigate", { preventDefault() {} }, `${require("./accessHeadersWindow").ANSWER_SCHEME}headers:${form}`);
  await edit;
  assert.deepEqual(relaunchOrder(rig), ["flush", "flushCookies", "relaunch", "exit:0"]);
});

test("choosing a client certificate again flushes storage before it exits", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  rig.dialogs.answer = 1;
  await menuOf(rig).find((item) => item.label === "Client Certificate…").click();
  assert.deepEqual(relaunchOrder(rig), ["flush", "flushCookies", "relaunch", "exit:0"]);
});

test("a cookie store that cannot flush still restarts the app", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  rig.electron.session.defaultSession.cookies.flushStore = async () => { throw new Error("no cookies"); };
  rig.dialogs.answer = 1;
  await assert.rejects(serverMenu(rig).find((item) => item.label === STAGING).click(), /no cookies/);
  assert.deepEqual(relaunchOrder(rig), ["flush", "relaunch", "exit:0"]);
});

test("a flush that throws still restarts the app", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  rig.electron.session.defaultSession.flushStorageData = () => { throw new Error("no storage"); };
  rig.dialogs.answer = 1;
  await assert.rejects(serverMenu(rig).find((item) => item.label === STAGING).click(), /no storage/);
  assert.deepEqual(relaunchOrder(rig), ["relaunch", "exit:0"]);
});

test("cancelling a switch rebuilds the menu so the loaded server is the ticked one", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  const menu = serverMenu(rig);
  const built = rig.menus.length;
  rig.dialogs.answer = 0;
  // Electron ticks the radio item it was clicked on before the click handler runs.
  menu.find((item) => item.label === STAGING).checked = true;
  await menu.find((item) => item.label === STAGING).click();
  assert.equal(rig.electron.app.relaunches, 0);
  assert.ok(rig.menus.length > built, "the menu was built again");
  const radios = rig.menus.at(-1)[0].submenu.find((item) => item.label === "Server").submenu.filter((item) => item.type === "radio");
  assert.deepEqual(radios.map((item) => [item.label, item.checked]), [["codecast.sh", false], [STAGING, false], [HOST, true]]);
});

test("cancelling a switch to codecast.sh rebuilds the menu too", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  const menu = serverMenu(rig);
  const built = rig.menus.length;
  rig.dialogs.answer = 0;
  await menu.find((item) => item.label === "codecast.sh").click();
  assert.ok(rig.menus.length > built);
});

test("a switch that goes through does not rebuild a menu the restart replaces", async () => {
  const rig = harness.loadShell(settingsA(), { packaged: true });
  const menu = serverMenu(rig);
  const built = rig.menus.length;
  rig.dialogs.answer = 1;
  await menu.find((item) => item.label === STAGING).click();
  assert.equal(rig.menus.length, built);
});

// A to B, then the shell starts again on what the switch saved.
test("after a switch, the next run installs only the new server's headers and certificate", async () => {
  const vault = createVault(require("./mainTestRig").fakeElectron().electron.safeStorage);
  const header = (origin, token, convex) => sealAccess({ origin, convex, headers: [{ name: "X-Access-Token", value: token }], vault });
  const cert = (origin, fingerprint) => ({ origin, identities: { [origin]: { fingerprint, subject: fingerprint, issuer: "ca" } } });
  const A = "https://a.example.com";
  const B = "https://b.example.com";
  const CONVEX_A = "https://api.a.example.com";
  const CONVEX_B = "https://api.b.example.com";
  const first = harness.loadShell({
    customServer: A,
    customServerAccess: header(A, "token-a", CONVEX_A),
    customServerCert: cert(A, "sha256/cert-a"),
    servers: { [B]: { access: header(B, "token-b", CONVEX_B), cert: cert(B, "sha256/cert-b") } },
  }, { packaged: true });
  first.dialogs.answer = 1;
  await serverMenu(first).find((item) => item.label === B).click();
  assert.equal(first.electron.app.relaunches, 1);
  const saved = harness.readSettings();
  harness.teardown();
  harness.setup();

  // The relaunch: the real main.js again, on the settings the switch wrote.
  const rig = harness.loadShell(saved, { packaged: true });
  await rig.ready();
  assert.equal(rig.beforeSend.length, 1, "one header hook, installed at startup");
  const { filter, handler } = rig.beforeSend[0];
  assert.deepEqual(filter.urls.sort(), [`https://b.example.com/*`, `https://api.b.example.com/*`, `wss://b.example.com/*`, `wss://api.b.example.com/*`].sort());
  const sent = (url) => {
    let out;
    handler({ url, resourceType: "mainFrame", requestHeaders: {} }, (reply) => { out = reply; });
    return out.requestHeaders;
  };
  assert.deepEqual(sent(`${B}/inbox`), { "X-Access-Token": "token-b" });
  assert.deepEqual(sent(`${CONVEX_B}/api`), { "X-Access-Token": "token-b" });
  for (const url of [`${A}/inbox`, `${CONVEX_A}/api`, "https://codecast.sh/"]) assert.equal(sent(url), undefined, `${url} gets none`);
  assert.equal(JSON.stringify(rig.beforeSend).includes("token-a"), false);

  const ask = (url, list) => {
    let answered = "none";
    const event = { preventDefault() {} };
    const contents = { session: rig.electron.session.defaultSession };
    rig.listeners.get("select-client-certificate")(event, contents, url, list, (...c) => { answered = c; });
    return answered;
  };
  const list = [{ fingerprint: "sha256/cert-a" }, { fingerprint: "sha256/cert-b" }];
  assert.equal(ask("b.example.com:443", list)[0].fingerprint, "sha256/cert-b");
  assert.deepEqual(ask("a.example.com:443", list), [], "A's certificate is offered to nobody");
  assert.deepEqual(ask("api.a.example.com:443", list), []);
});
