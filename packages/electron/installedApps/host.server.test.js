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

function rig({ server = SERVER, plan, platformName = "test", records = {}, pageFetch, shellAlive = false, openRoute, askAgent, cookies } = {}) {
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
  const cookieAsks = [];
  const serverPages = {
    server,
    plan: async (slug) => {
      if (!server) return null;
      planned.push(slug);
      return plan ? plan(slug) : { base: PAGES, server, own: false, proxy: true };
    },
    accessOf: () => ({ state: "ok", pairs: null }),
    cookies: async (ask) => (cookieAsks.push(ask), cookies ? cookies(ask) : { cookies: [{ name: "CAS", value: "v", path: "/" }], host: "pages.example.com" }),
    fetchFor: (record) => (record && record.page ? async (url, init) => (viaPage.push({ url, init, base: record.page.base }), pageFetch ? pageFetch(url) : { ok: false, status: 404 }) : null),
  };
  let deps = null;
  const opened = [];
  const openedHeaders = [];
  const platformCalls = [];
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
    shellAlive: () => shellAlive,
    ...(openRoute ? { openRoute } : {}),
    ...(askAgent ? { askAgent } : {}),
    openInCodecast: () => opened.push("codecast"),
    fetchImpl: async (url) => (plain.push(url), { ok: false, status: 404 }),
    log: () => {},
    settings,
    createPlatform(d) {
      deps = d;
      const platform = { name: platformName, emit() {}, accessChanged: () => platformCalls.push("accessChanged"), open: async () => {}, reload() {}, isOpen: () => true, anchor: () => null, install: async () => ({}), uninstall: async () => {}, closeAll() {} };
      for (const key of HOST_METHODS) if (!MAIN_METHODS.has(key)) platform[key] = () => null;
      return platform;
    },
  });
  host.installIpc();
  host.start();
  const shell = (channel, ...args) => handlers.get(channel)({ sender: {} }, ...args);
  return { host, registry, consent, asks, shell, opened, platformCalls, cookieAsks, engine: () => host.engine, deps: () => deps, plain, viaPage, planned, openedHeaders, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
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

test("a Mac install from a server behind a proxy asks the proxy for its cookie first, and records the install when it gets one", async () => {
  const r = rig({ platformName: "mac" });
  r.consent.answers.push({ grants: [] });
  assert.deepEqual(await r.shell("apps:install", INFO), { installed: true, slug: SLUG });
  assert.deepEqual(r.cookieAsks, [{ page: { base: PAGES, server: SERVER, own: false, proxy: true }, slug: SLUG, gate: { k: "key1" } }]);
  assert.equal(r.asks[0].pageAddress, `pages.example.com/${SLUG}`, "the confirmation names the host the page opens from");
  assert.equal(r.registry.get(SLUG).page.proxy, true);
  r.done();
});

test("a Mac install the proxy cannot serve is turned down in words before the sheet, and nothing is recorded", async () => {
  for (const code of ["no-cookie", "cookie-refused", "cookie-domain", "proxy", "unreachable", "headers-gone"]) {
    const r = rig({ platformName: "mac", cookies: async () => { throw new PageError(code); } });
    assert.deepEqual(await r.shell("apps:install", INFO), { installed: false, refused: SERVER_WORDS[code] }, code);
    assert.deepEqual(r.asks, [], `${code}: nobody is asked`);
    assert.equal(r.registry.get(SLUG), null, `${code}: nothing is recorded`);
    r.done();
  }
});

test("a Mac install from a server that needs no headers asks for no cookie, and Windows never does", async () => {
  const open = rig({ platformName: "mac", plan: async () => ({ base: PAGES, server: SERVER, own: true, proxy: false }) });
  open.consent.answers.push({ grants: [] });
  assert.equal((await open.shell("apps:install", INFO)).installed, true);
  assert.deepEqual(open.cookieAsks, []);
  open.done();
  const win = rig({ platformName: "electron" });
  win.consent.answers.push({ grants: [] });
  assert.equal((await win.shell("apps:install", INFO)).installed, true);
  assert.deepEqual(win.cookieAsks, [], "Windows sends the headers itself");
  win.done();
  // codecast.sh on a Mac: as before, nothing asked.
  const prod = rig({ platformName: "mac", server: null });
  prod.consent.answers.push({ grants: [] });
  assert.equal((await prod.shell("apps:install", INFO)).installed, true);
  assert.deepEqual(prod.cookieAsks, []);
  assert.equal(prod.registry.get(SLUG).page, undefined);
  prod.done();
});

test("the host answers the Mac host's cookie asks from the record's own page, and an app not behind a proxy has none", async () => {
  const r = rig({ platformName: "mac" });
  r.consent.answers.push({ grants: [] });
  await r.shell("apps:install", INFO);
  r.cookieAsks.length = 0;
  const got = await r.deps().proxyCookies(SLUG);
  assert.equal(got.cookies.length, 1);
  assert.deepEqual(r.cookieAsks[0].page, { base: PAGES, server: SERVER, own: false, proxy: true });
  assert.deepEqual(r.cookieAsks[0].gate, { k: "key1" });
  assert.deepEqual(await r.deps().proxyCookies("nope0000"), { cookies: [], host: null });
  r.done();
  const open = rig({ platformName: "mac", plan: async () => ({ base: PAGES, server: SERVER, own: true, proxy: false }) });
  open.consent.answers.push({ grants: [] });
  await open.shell("apps:install", INFO);
  assert.deepEqual(await open.deps().proxyCookies(SLUG), { cookies: [], host: null });
  assert.deepEqual(open.cookieAsks, []);
  open.done();
});

test("the exchange for the Mac host gets only the page's gate keys, never an identity token the record holds", async () => {
  const r = rig({ platformName: "mac" });
  r.consent.answers.push({ grants: [] });
  await r.shell("apps:install", INFO);
  r.registry.update(SLUG, { gate: { ...r.registry.gateOf(SLUG), i: "identity-token", x: "other", e: "env1", m: "mode1" } });
  r.cookieAsks.length = 0;
  await r.deps().proxyCookies(SLUG);
  assert.deepEqual(r.cookieAsks[0].gate, { k: "key1", e: "env1", m: "mode1" });
  r.done();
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

// ── apps of another server than the chosen one ──
const heldOf = (server, extra = {}) => ({ slug: SLUG, name: "Vitals", grants: [], gate: { k: "S(key1)" }, facts: INFO, page: server ? { base: PAGES, server, own: false, proxy: false } : undefined, ...extra });
const NEWER = { ...INFO, version: 9, app: { ...INFO.app, name: "Vitals 2" } };

test("the shell's facts and gate keys stay with its own server: another server's app is neither listed with keys nor changed by them", async () => {
  const r = rig({ server: OTHER_SERVER, records: { [SLUG]: heldOf(SERVER) } });
  const [row] = await r.shell("apps:list");
  assert.equal(row.elsewhere, true);
  assert.equal("gate" in row, false, "no key of this app goes to a shell of another server");
  const before = r.registry.get(SLUG).facts;
  await r.shell("apps:facts", SLUG, NEWER);
  assert.deepEqual(r.registry.get(SLUG).facts, before, "the shell's answer for another server's page changes nothing");
  assert.equal(r.host.takeFacts(SLUG, NEWER), false);
  // The shell's own server and codecast.sh's records stay fed as they were.
  const own = rig({ server: SERVER, records: { [SLUG]: heldOf(SERVER) } });
  const [mine] = await own.shell("apps:list");
  assert.deepEqual(mine.gate, { k: "key1" });
  assert.equal("elsewhere" in mine, false);
  await own.shell("apps:facts", SLUG, NEWER);
  assert.equal(own.registry.get(SLUG).facts.version, 9);
  r.done();
  own.done();
});

test("an app of another server shows its icon without gate keys, in Settings and in a sheet of the chosen server's window", async () => {
  const facts = { ...INFO, icons: { 512: `${SERVER}/a/${SLUG}?icon=512` } };
  const iconIn = async (server) => {
    const r = rig({ server, records: { [SLUG]: heldOf(SERVER, { facts, grants: ["notifications"], grantedVersion: 1 }) } });
    const listed = (await r.shell("apps:list"))[0].iconUrl;
    await r.host.open(SLUG);
    await flush();
    const sheet = r.asks[0].info.icons["512"];
    r.done();
    return [listed, sheet];
  };
  for (const url of await iconIn(OTHER_SERVER)) assert.equal(url, `${SERVER}/a/${SLUG}?icon=512`);
  for (const url of await iconIn(SERVER)) assert.equal(url, `${SERVER}/a/${SLUG}?icon=512&k=key1`);
});

test("a codecast.sh install is another server's app while a self-hosted one is chosen, and the other way round", async () => {
  const prod = rig({ server: SERVER, records: { [SLUG]: heldOf(null) } });
  const [row] = await prod.shell("apps:list");
  assert.equal(row.elsewhere, true);
  assert.equal("gate" in row, false);
  await prod.shell("apps:facts", SLUG, NEWER);
  assert.equal(prod.registry.get(SLUG).facts.version, 7);
  prod.done();
  const self = rig({ server: null, records: { [SLUG]: heldOf(SERVER) } });
  assert.equal((await self.shell("apps:list"))[0].elsewhere, true);
  self.done();
  // With codecast.sh chosen and a codecast.sh record nothing changes.
  const same = rig({ server: null, records: { [SLUG]: heldOf(null) } });
  const [plainRow] = await same.shell("apps:list");
  assert.deepEqual(plainRow.gate, { k: "key1" });
  assert.equal("elsewhere" in plainRow, false);
  await same.shell("apps:facts", SLUG, NEWER);
  assert.equal(same.registry.get(SLUG).facts.version, 9);
  same.done();
});

test("an app of another server gets its facts by asking its own page, with the shell alive or not", async () => {
  const answer = { ok: true, json: async () => NEWER };
  // A self-hosted app under another chosen server: its own page, its own server's fetch.
  const r = rig({ server: OTHER_SERVER, shellAlive: true, records: { [SLUG]: heldOf(SERVER) }, pageFetch: () => answer });
  r.deps().onFocus(SLUG);
  await flush();
  assert.deepEqual(r.viaPage.map((c) => c.url), [`${PAGES}/${SLUG}?app=1&k=key1`]);
  assert.equal(r.registry.get(SLUG).facts.version, 9);
  r.done();
  // A codecast.sh app under a self-hosted server asks a.codecast.sh itself.
  const prod = rig({ server: SERVER, shellAlive: true, records: { [SLUG]: heldOf(null) } });
  prod.deps().onFocus(SLUG);
  await flush();
  assert.deepEqual(prod.plain, [`https://a.codecast.sh/${SLUG}?app=1&k=key1`]);
  prod.done();
  // An app of the shell's own server is left to the shell while it is alive.
  const own = rig({ server: SERVER, shellAlive: true, records: { [SLUG]: heldOf(SERVER) }, pageFetch: () => answer });
  own.deps().onFocus(SLUG);
  await flush();
  assert.equal(own.viaPage.length, 0);
  own.done();
});

test("the grants and the uninstall of an app of another server stay the person's to change", async () => {
  const r = rig({ server: OTHER_SERVER, records: { [SLUG]: heldOf(SERVER) } });
  assert.deepEqual(await r.shell("apps:set-grants", SLUG, ["notifications"]), ["notifications"]);
  assert.equal(await r.shell("apps:uninstall", SLUG), true);
  assert.equal(r.registry.get(SLUG), null);
  r.done();
});

test("an app of a self-hosted server that is not chosen cannot act on the chosen server, and says which server it belongs to", async () => {
  const routed = [];
  const asked = [];
  const deps = { openRoute: (route) => routed.push(route), askAgent: async (...a) => (asked.push(a), { answer: "x" }) };
  const frame = { version: 7, surface: "window" };
  const call = (r, module, method, args) => r.engine().handle(SLUG, frame, { id: 1, module, method, args });
  const granted = (server) => heldOf(server, { grants: ["agent"], grantedVersion: 7 });
  const r = rig({ server: OTHER_SERVER, records: { [SLUG]: granted(SERVER) }, ...deps });
  for (const reply of [await call(r, "app", "openInCodecast", ["/tasks/ct-1"]), await call(r, "agent", "ask", ["hello"])]) {
    assert.equal(reply.ok, false);
    assert.match(reply.message, /codecast\.example\.com/, "names the app's server");
    assert.match(reply.message, /Switch to that server/);
  }
  assert.throws(() => r.deps().openInCodecast(SLUG), /Switch to that server/);
  assert.deepEqual([routed, asked, r.opened], [[], [], []], "nothing reached the chosen server");
  // The chosen server's own app, and a codecast.sh app, act as they did.
  const own = rig({ server: SERVER, records: { [SLUG]: granted(SERVER) }, ...deps });
  assert.equal((await call(own, "app", "openInCodecast", ["/tasks/ct-1"])).ok, true);
  assert.equal((await call(own, "agent", "ask", ["hi"])).ok, true);
  own.deps().openInCodecast(SLUG);
  assert.deepEqual(own.opened, ["codecast"]);
  const prod = rig({ server: SERVER, records: { [SLUG]: granted(null) }, ...deps });
  assert.equal((await call(prod, "app", "openInCodecast", ["/tasks/ct-2"])).ok, true);
  assert.equal((await call(prod, "agent", "ask", ["hi"])).ok, true);
  prod.deps().openInCodecast(SLUG);
  assert.deepEqual(prod.opened, ["codecast"]);
  assert.deepEqual(routed, ["/tasks/ct-1", "/tasks/ct-2"]);
  assert.equal(asked.length, 2);
  r.done();
  own.done();
  prod.done();
});

test("a held install is named before the proxy is asked: an installed page of the same name says that", async () => {
  const r = rig({ platformName: "mac", records: { [SLUG]: heldOf(null) } });
  assert.deepEqual(await r.shell("apps:install", INFO), { installed: false, refused: SERVER_WORDS["other-server"] });
  assert.deepEqual(r.cookieAsks, []);
  r.done();
});

test("a locked page is told from the proxy by its own {\"error\":\"Locked\"} answer", async () => {
  const locked = rig({ pageFetch: () => ({ ok: false, status: 403 }) });
  locked.registry.add({ slug: SLUG, name: "Vitals", gate: {}, facts: INFO, page: { base: PAGES, server: SERVER, own: false, proxy: false } });
  assert.equal(await locked.deps().pageLocked(SLUG), true);
  locked.done();
  const proxy = rig({ pageFetch: () => { throw new PageError("proxy"); } });
  proxy.registry.add({ slug: SLUG, name: "Vitals", gate: {}, facts: INFO, page: { base: PAGES, server: SERVER, own: false, proxy: false } });
  assert.equal(await proxy.deps().pageLocked(SLUG), false);
  proxy.done();
  const odd = rig({ pageFetch: () => ({ ok: true, status: 200 }) });
  odd.registry.add({ slug: SLUG, name: "Vitals", gate: {}, facts: INFO, page: { base: PAGES, server: SERVER, own: false, proxy: false } });
  assert.equal(await odd.deps().pageLocked(SLUG), false, "an answer that is no refusal is no lock");
  odd.done();
});

test("a change of the saved headers or servers reaches the open apps", () => {
  const r = rig();
  r.host.accessChanged();
  assert.deepEqual(r.platformCalls, ["accessChanged"]);
  r.done();
});
