// Run: node --test packages/electron/installedApps/host.server.test.js
//
// host.js with a self-hosted server chosen (docs/architecture/installed-apps.md,
// "Apps from your own server"): where an install opens from, what the sheet
// shows, which fetch carries the headers, and that codecast.sh stays as it was.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAppsHost } = require("./host");
const { createRegistry } = require("./registry");
const { HOST_METHODS, MAIN_METHODS } = require("./engine");
const { createSettingsFile } = require("../settingsFile");
const { PageError, SERVER_WORDS } = require("./serverPages");

const SERVER = "https://codecast.example.com";
const OTHER_SERVER = "https://second.example.com";
const PAGES = "https://pages.example.com";
const SLUG = "k3j2h4ab";
const INFO = {
  slug: SLUG,
  title: "Vitals",
  version: 7,
  app: { name: "Vitals", icon: null, window: { width: 420, height: 640 }, tray: { icon: "tray.png", width: 360, height: 480, tooltip: "Vitals" }, permissions: ["notifications"] },
  // The shell's own answer names its own origin for icons: the host does not fetch these.
  icons: { 512: `${SERVER}/a/${SLUG}?icon=512&k=key1`, 1024: `${SERVER}/a/${SLUG}?icon=1024&k=key1` },
  relation: "owner",
  policy: { install: true, fullAccess: false },
  gate: { k: "key1" },
};

function rig({ server = SERVER, plan, platformName = "test", records = {}, pageFetch } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-host-server-"));
  const settings = createSettingsFile(() => path.join(dir, "settings.json"));
  settings.update({ installedApps: records });
  const registry = createRegistry({ settings, sealer: { seal: (s) => `S(${s})`, open: (s) => s.replace(/^S\((.*)\)$/, "$1") } });
  const asks = [];
  const consent = { answers: [], ask: (request) => (asks.push(request), Promise.resolve(consent.answers.shift() ?? null)), get: () => null, answer: () => true, cancelAll() {} };
  const handlers = new Map();
  const plain = [];
  const viaPage = [];
  const planned = [];
  const serverPages = {
    server,
    plan: async (slug) => {
      if (!server) return null;
      planned.push(slug);
      return plan ? plan(slug) : { base: PAGES, server, own: false, proxy: true };
    },
    accessOf: () => ({ state: "ok", pairs: null }),
    fetchFor: (record) => (record && record.page ? async (url, init) => (viaPage.push({ url, init, base: record.page.base }), pageFetch ? pageFetch(url) : { ok: false, status: 404 }) : null),
  };
  let deps = null;
  const openedHeaders = [];
  const host = createAppsHost({
    registry,
    consent,
    ipc: { handle: (ch, fn) => handlers.set(ch, fn), on: (ch, fn) => handlers.set(ch, fn) },
    broadcast: () => {},
    pageOrigin: "https://a.codecast.sh",
    serverPages,
    openAccessHeaders: (slug) => openedHeaders.push(slug),
    appsDir: path.join(dir, "apps"),
    imaging: { resize: (png) => png },
    shell: {},
    shellAlive: () => false,
    fetchImpl: async (url) => (plain.push(url), { ok: false, status: 404 }),
    log: () => {},
    settings,
    createPlatform(d) {
      deps = d;
      const platform = { name: platformName, emit() {}, open: async () => {}, reload() {}, isOpen: () => true, anchor: () => null, install: async () => ({}), uninstall: async () => {}, closeAll() {} };
      for (const key of HOST_METHODS) if (!MAIN_METHODS.has(key)) platform[key] = () => null;
      return platform;
    },
  });
  host.installIpc();
  host.start();
  const shell = (channel, ...args) => handlers.get(channel)({ sender: {} }, ...args);
  return { host, registry, consent, asks, shell, deps: () => deps, plain, viaPage, planned, openedHeaders, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const flush = () => new Promise((r) => setImmediate(r));

test("with a server chosen an install keeps the address that server named, and opens from it", async () => {
  const r = rig({ plan: async () => ({ base: `${PAGES}/cli/a`, server: SERVER, own: false, proxy: true }) });
  r.consent.answers.push({ grants: ["notifications"] });
  assert.deepEqual(await r.shell("apps:install", INFO), { installed: true, slug: SLUG });
  assert.deepEqual(r.planned, [SLUG]);
  assert.deepEqual(r.registry.get(SLUG).page, { base: `${PAGES}/cli/a`, server: SERVER, own: false, proxy: true });
  assert.equal(r.deps().pageUrl(SLUG, "window"), `${PAGES}/cli/a/${SLUG}?host=app&surface=window&k=key1`);
  assert.equal(r.deps().pageBaseOf(SLUG), `${PAGES}/cli/a`);
  r.done();
});

test("the confirmation shows the host the page opens from, not the server's /a link", async () => {
  const r = rig({ plan: async () => ({ base: `${PAGES}/cli/a`, server: SERVER, own: false, proxy: false }) });
  await r.shell("apps:install", INFO);
  assert.equal(r.asks[0].kind, "install");
  assert.equal(r.asks[0].pageAddress, `pages.example.com/cli/a/${SLUG}`);
  // The review and the permission asks of that app say the same.
  r.consent.answers.push({ grants: ["notifications"] });
  await r.shell("apps:install", INFO);
  r.asks.length = 0;
  r.consent.answers.push({ grants: [] });
  r.host.takeFacts(SLUG, { ...INFO, version: 8 });
  await flush();
  assert.equal(r.asks[0]?.kind, "review");
  assert.equal(r.asks[0].pageAddress, `pages.example.com/cli/a/${SLUG}`);
  r.done();
});

test("an app's facts, icon and tray icon are fetched from its own page address with the page fetch", async () => {
  const r = rig({ pageFetch: () => ({ ok: true, json: async () => ({ ...INFO, version: 7 }), arrayBuffer: async () => new ArrayBuffer(0) }) });
  r.consent.answers.push({ grants: [] });
  await r.shell("apps:install", INFO);
  const urls = r.viaPage.map((c) => c.url);
  assert.equal(urls[0], `${PAGES}/${SLUG}?icon=1024&k=key1`, "the icon comes from the page host, not the address the shell's answer names");
  assert.ok(urls.every((u) => u.startsWith(`${PAGES}/`)), urls.join(", "));
  r.viaPage.length = 0;
  r.deps().onFocus(SLUG);
  await flush();
  assert.deepEqual(r.viaPage.map((c) => c.url), [`${PAGES}/${SLUG}?app=1&k=key1`]);
  assert.equal(r.plain.length, 0, "nothing went through the plain fetch");
  r.done();
});

test("the address comes from the server and nowhere else: a renderer's install message cannot set it", async () => {
  const r = rig();
  r.consent.answers.push({ grants: [] });
  const evil = "https://evil.example";
  await r.shell("apps:install", { ...INFO, page: { base: evil, server: evil, own: false, proxy: false }, pageBase: evil, pageAddress: "evil.example/x", pageOrigin: evil });
  assert.equal(r.registry.get(SLUG).page.base, PAGES);
  assert.equal(r.asks[0].pageAddress, `pages.example.com/${SLUG}`);
  assert.equal(r.deps().pageBaseOf(SLUG), PAGES);
  r.done();
});

test("a later switch of servers does not move an installed app", async () => {
  const old = { base: `${PAGES}/cli/a`, server: SERVER, own: false, proxy: true };
  const r = rig({ server: OTHER_SERVER, records: { [SLUG]: { slug: SLUG, name: "Vitals", grants: [], gate: { k: "S(key1)" }, facts: INFO, page: old } }, pageFetch: () => ({ ok: false, status: 404 }) });
  assert.equal(r.deps().pageUrl(SLUG, "window"), `${PAGES}/cli/a/${SLUG}?host=app&surface=window&k=key1`);
  r.deps().onFocus(SLUG);
  await flush();
  assert.equal(r.viaPage[0].base, `${PAGES}/cli/a`);
  assert.equal(r.planned.length, 0, "no server was asked");
  r.done();
});

test("apps installed before keep working unchanged, whichever server is chosen now", async () => {
  const before = { slug: SLUG, name: "Vitals", grants: [], gate: { k: "S(key1)" }, facts: INFO };
  for (const server of [null, SERVER]) {
    const r = rig({ server, records: { [SLUG]: before } });
    assert.equal(r.deps().pageUrl(SLUG, "tray"), `https://a.codecast.sh/${SLUG}?host=app&surface=tray&k=key1`);
    assert.equal(r.deps().pageBaseOf(SLUG), "https://a.codecast.sh");
    r.deps().onFocus(SLUG);
    await flush();
    assert.deepEqual(r.plain, [`https://a.codecast.sh/${SLUG}?app=1&k=key1`], "the plain fetch, to codecast.sh's page origin");
    assert.equal(r.viaPage.length, 0);
    assert.equal((await r.shell("apps:list"))[0].pageAddress, undefined);
    r.done();
  }
});

test("with codecast.sh chosen nothing is asked and the install is what it was", async () => {
  const r = rig({ server: null });
  r.consent.answers.push({ grants: [] });
  await r.shell("apps:install", INFO);
  assert.deepEqual(r.planned, []);
  assert.equal(r.registry.get(SLUG).page, undefined);
  assert.equal("pageAddress" in r.asks[0], false);
  assert.equal(r.deps().pageUrl(SLUG, "window"), `https://a.codecast.sh/${SLUG}?host=app&surface=window&k=key1`);
  r.done();
});

test("a Mac only refuses, in words, and asks nothing", async () => {
  const r = rig({ platformName: "mac" });
  assert.deepEqual(await r.shell("apps:install", INFO), { installed: false, refused: SERVER_WORDS["mac-server"] });
  assert.match(SERVER_WORDS["mac-server"], /not available on a Mac yet/);
  assert.deepEqual(r.planned, []);
  assert.deepEqual(r.asks, []);
  assert.equal(r.registry.get(SLUG), null);
  r.done();
  // On a Mac with codecast.sh chosen, installing is as before.
  const prod = rig({ platformName: "mac", server: null });
  prod.consent.answers.push({ grants: [] });
  assert.equal((await prod.shell("apps:install", INFO)).installed, true);
  prod.done();
});

test("a server's refusal is handed to the shell as words, with no sheet and no record", async () => {
  for (const code of ["own-origin", "no-address", "codecast-edge", "proxy", "no-https"]) {
    const r = rig({ plan: async () => { throw new PageError(code); } });
    assert.deepEqual(await r.shell("apps:install", INFO), { installed: false, refused: SERVER_WORDS[code] }, code);
    assert.deepEqual(r.asks, [], code);
    assert.equal(r.registry.get(SLUG), null, code);
    r.done();
  }
  assert.match(SERVER_WORDS["own-origin"], /ARTIFACT_EDGE_URL/);
  assert.match(SERVER_WORDS["own-origin"], /behind the same proxy/);
  const odd = rig({ plan: async () => { throw new Error("boom"); } });
  await assert.rejects(odd.shell("apps:install", INFO), /boom/, "anything but a refusal still fails loudly");
  odd.done();
});

test("one install per page name: another server's page of the same name is not this one", async () => {
  const held = { slug: SLUG, name: "Vitals", grants: [], gate: {}, facts: INFO, page: { base: PAGES, server: OTHER_SERVER, own: false, proxy: false } };
  const r = rig({ records: { [SLUG]: held } });
  assert.deepEqual(await r.shell("apps:install", INFO), { installed: false, refused: SERVER_WORDS["other-server"] });
  assert.equal(r.registry.get(SLUG).page.server, OTHER_SERVER);
  r.done();
  const prod = rig({ server: null, records: { [SLUG]: held } });
  assert.equal((await prod.shell("apps:install", INFO)).refused, SERVER_WORDS["other-server"]);
  prod.done();
  // The same server installing again just opens it.
  const again = rig({ records: { [SLUG]: { ...held, page: { ...held.page, server: SERVER } } } });
  assert.deepEqual(await again.shell("apps:install", INFO), { installed: true, already: true });
  again.done();
});

test("Settings lists where an app from a server opens from, and a refusal cover's control reaches Access Headers", async () => {
  const r = rig({ records: { [SLUG]: { slug: SLUG, name: "Vitals", grants: [], gate: {}, facts: INFO, page: { base: `${PAGES}/cli/a`, server: SERVER, own: false, proxy: true } } } });
  assert.equal((await r.shell("apps:list"))[0].pageAddress, `pages.example.com/cli/a/${SLUG}`);
  r.deps().openAccessHeaders(SLUG);
  assert.deepEqual(r.openedHeaders, [SLUG]);
  r.done();
});
