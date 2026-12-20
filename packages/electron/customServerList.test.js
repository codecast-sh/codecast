// Run: node --test packages/electron/customServerList.test.js
//
// Several self-hosted servers in one app: the list of confirmed servers, the
// switch between them, and what stays with each server while it is not the one
// this run loads (its sealed access headers and remembered certificate).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { knownServers, switchPatch, forgetPatch, serverOrigins, sharedHosts, createServerSwitch } = require("./customServer");
const { createVault, sealAccess, resolveAccess } = require("./accessHeaders");
const { rememberedIdentities } = require("./clientCertificate");

const A = "https://a.example.com";
const B = "https://b.example.com";
const CONVEX_A = "https://api.a.example.com";

// A stand-in for Electron's safeStorage: not a real cipher, only a sealed form that is not the typed value.
function fakeVault() {
  return createVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "keychain",
    encryptString: (s) => Buffer.from(`sealed:${s}`),
    decryptString: (b) => b.toString().replace(/^sealed:/, ""),
  });
}
const pairs = (token) => [{ name: "X-Access-Token", value: token }];
const cert = (origin) => ({ origin, identities: { [origin]: { fingerprint: "sha256/abc", subject: "me", issuer: "ca" } } });

function settingsWith(customServer, vault, token) {
  return {
    customServer,
    customServerAccess: sealAccess({ origin: customServer, headers: pairs(token), vault }),
    customServerCert: cert(customServer),
  };
}

test("the list holds the active server and every server settings.json remembers, and only valid https origins", () => {
  assert.deepEqual(knownServers({}), []);
  assert.deepEqual(knownServers({ customServer: A }), [A]);
  assert.deepEqual(knownServers({ customServer: A, servers: { [B]: {}, [A]: {} } }), [B, A]);
  assert.deepEqual(knownServers({ customServer: A, servers: { [B]: {} } }), [B, A]);
  const junk = { "http://c.example.com": {}, "not a url": {}, "https://codecast.sh": {}, "https://user:pw@d.example.com": {}, "https://local.codecast.sh": {} };
  assert.deepEqual(knownServers({ servers: { ...junk, [B]: {} } }), [B]);
  assert.deepEqual(knownServers({ servers: [A] }), []);
  assert.deepEqual(knownServers({ servers: "x" }), []);
});

test("switching parks the leaving server's headers and certificate under its origin and brings the target's back", () => {
  const vault = fakeVault();
  let settings = settingsWith(A, vault, "token-for-a");
  // First visit to B: nothing of A's is carried over.
  settings = { ...settings, ...switchPatch(settings, B) };
  assert.equal(settings.customServer, B);
  assert.equal(settings.customServerAccess, undefined);
  assert.equal(settings.customServerCert, undefined);
  assert.equal(resolveAccess({ settings, customServer: B, vault }).origins.size, 0);
  assert.deepEqual(knownServers(settings), [A, B]);
  // B gets its own, then back to A.
  settings = { ...settings, customServerAccess: sealAccess({ origin: B, headers: pairs("token-for-b"), vault }) };
  settings = { ...settings, ...switchPatch(settings, A) };
  assert.equal(settings.customServer, A);
  const a = resolveAccess({ settings, customServer: A, vault });
  assert.deepEqual([...a.origins.keys()], [A]);
  assert.equal(a.origins.get(A)[0].value, "token-for-a");
  assert.deepEqual([...rememberedIdentities({ settings, customServer: A }).keys()], [A]);
  // and B's are parked again, never the active record of A.
  assert.equal(resolveAccess({ settings, customServer: B, vault }).origins.size, 0);
  settings = { ...settings, ...switchPatch(settings, B) };
  assert.equal(resolveAccess({ settings, customServer: B, vault }).origins.get(B)[0].value, "token-for-b");
});

test("a header or certificate record moves, it is never in two places", () => {
  const vault = fakeVault();
  const a = settingsWith(A, vault, "token-for-a");
  const parked = { ...a, ...switchPatch(a, B) };
  assert.ok(parked.servers[A].access && parked.servers[A].cert);
  assert.deepEqual(parked.servers[B], {});
  const back = { ...parked, ...switchPatch(parked, A) };
  assert.deepEqual(back.servers[A], {});
  assert.ok(back.customServerAccess && back.customServerCert);
});

test("a parked record that names another origin is dropped, not carried to the server asking for it", () => {
  const vault = fakeVault();
  const settings = { customServer: A, servers: { [B]: { access: sealAccess({ origin: A, headers: pairs("token-for-a"), vault }), cert: cert(A) } } };
  const patch = switchPatch(settings, B);
  assert.equal(patch.customServerAccess, undefined);
  assert.equal(patch.customServerCert, undefined);
});

test("going to codecast.sh parks the server and leaves no active record", () => {
  const vault = fakeVault();
  const a = settingsWith(A, vault, "token-for-a");
  const patch = switchPatch(a, null);
  assert.equal(patch.customServer, undefined);
  assert.equal(patch.customServerAccess, undefined);
  assert.equal(patch.customServerCert, undefined);
  assert.ok(patch.servers[A].access);
  assert.deepEqual(knownServers({ ...a, ...patch }), [A], "codecast.sh does not forget it");
});

test("a server's convex origin parks with it", () => {
  const vault = fakeVault();
  const a = { customServer: A, customServerAccess: sealAccess({ origin: A, convex: CONVEX_A, headers: pairs("t"), vault }) };
  const away = { ...a, ...switchPatch(a, B) };
  const back = { ...away, ...switchPatch(away, A) };
  assert.deepEqual([...resolveAccess({ settings: back, customServer: A, vault }).origins.keys()].sort(), [A, CONVEX_A].sort());
});

test("forgetting a server drops it and what it parked, and leaves the others", () => {
  const vault = fakeVault();
  const a = settingsWith(A, vault, "token-for-a");
  const both = { ...a, ...switchPatch(a, B) }; // A parked, B active
  const patch = forgetPatch(both, A);
  assert.deepEqual(Object.keys(patch.servers), [B]);
  assert.equal("customServer" in patch, false, "the active server is untouched");
  const active = forgetPatch(both, B);
  assert.equal(active.customServer, undefined);
  assert.deepEqual(Object.keys(active.servers), [A], "the other server stays, with its parked record");
  assert.ok(active.servers[A].access);
  assert.deepEqual(forgetPatch(both, "https://never.example.com"), null, "an unknown server changes nothing");
});

// A stand-in for the dialog, the settings file and the app.
// `whileAsking` runs while a dialog is open, as something else changing the settings would; `clear` stands in for the storage clear.
function rig({ settings = {}, current = null, local = false, envUrl, confirm = 1, whileAsking, clear } = {}) {
  const boxes = [];
  const store = { ...settings };
  const cleared = [];
  let relaunches = 0;
  let refreshes = 0;
  const sw = createServerSwitch({
    BrowserWindow: class extends EventEmitter {},
    dialog: { showMessageBox: async (opts) => { boxes.push(opts); whileAsking?.(store); return { response: opts.buttons.length > 1 ? confirm : 0 }; } },
    settings: { load: () => store, update: (patch) => Object.assign(store, patch) },
    relaunch: () => { relaunches++; },
    clearStorage: async (origins, keepHosts) => { await clear?.(origins, keepHosts); cleared.push(origins); },
    refresh: () => { refreshes++; },
    current,
    local,
    envUrl,
  });
  return { sw, boxes, store, cleared, relaunches: () => relaunches, refreshes: () => refreshes };
}

test("switching to a server already confirmed asks once, defaults to Cancel, relaunches and signs nobody out", async () => {
  const vault = fakeVault();
  const settings = { ...settingsWith(A, vault, "token-for-a"), servers: { [B]: {} } };
  const r = rig({ settings, current: A });
  await r.sw.use(B);
  const box = r.boxes[0];
  assert.match(box.message, /b\.example\.com/);
  assert.equal(box.buttons[box.defaultId], "Cancel");
  assert.equal(box.cancelId, box.defaultId);
  assert.equal(r.store.customServer, B);
  assert.ok(r.store.servers[A].access, "A keeps its headers");
  assert.equal(r.relaunches(), 1);
  assert.deepEqual(r.cleared, [], "no stored session is cleared by a switch");
});

test("declining the switch changes nothing", async () => {
  const r = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A, confirm: 0 });
  await r.sw.use(B);
  assert.equal(r.store.customServer, A);
  assert.equal(r.relaunches(), 0);
});

test("a server that was never confirmed cannot be switched to, so a new origin always goes through the add flow", async () => {
  const r = rig({ settings: { customServer: A }, current: A });
  await r.sw.use("https://new.example.com");
  await r.sw.use("http://a.example.com");
  await r.sw.use(`${"https"}://u:p@${"b.example.com"}`);
  assert.deepEqual(r.boxes, []);
  assert.equal(r.store.customServer, A);
  assert.equal(r.relaunches(), 0);
});

test("switching to codecast.sh keeps the server in the list and its session untouched", async () => {
  const vault = fakeVault();
  const r = rig({ settings: settingsWith(A, vault, "token-for-a"), current: A });
  await r.sw.use(null);
  assert.equal(r.store.customServer, undefined);
  assert.deepEqual(knownServers(r.store), [A]);
  assert.deepEqual(r.cleared, []);
  assert.equal(r.relaunches(), 1);
  const none = rig({ current: null });
  await none.sw.use(null);
  assert.deepEqual(none.boxes, []);
});

test("the server this run already loads is not switched to", async () => {
  const r = rig({ settings: { customServer: A }, current: A });
  await r.sw.use(A);
  assert.deepEqual(r.boxes, []);
  assert.equal(r.relaunches(), 0);
});

test("with CODECAST_URL set a switch only says the variable wins", async () => {
  const r = rig({ settings: { servers: { [B]: {} } }, envUrl: "https://dev.example.com" });
  await r.sw.use(B);
  await r.sw.forget(B);
  assert.equal(r.boxes.length, 2);
  for (const box of r.boxes) assert.match(box.detail, /CODECAST_URL/);
  assert.equal(r.relaunches(), 0);
  assert.deepEqual(r.cleared, []);
});

test("forgetting a server that is not loaded confirms, signs out of that server only and keeps the app running", async () => {
  const vault = fakeVault();
  const a = { ...settingsWith(A, vault, "token-for-a"), customServerAccess: sealAccess({ origin: A, convex: CONVEX_A, headers: pairs("t"), vault }) };
  const settings = { ...a, ...switchPatch(a, B) }; // B active, A parked
  const r = rig({ settings, current: B });
  await r.sw.forget(A);
  const box = r.boxes[0];
  assert.equal(box.buttons[box.defaultId], "Cancel");
  assert.match(box.detail, /signs you out/i);
  assert.deepEqual(r.cleared, [[A, CONVEX_A]], "A's web origin and its convex origin, and nothing of B's");
  assert.deepEqual(knownServers(r.store), [B]);
  assert.equal(r.store.customServer, B);
  assert.equal(r.store.pendingClear, undefined, "the record is dropped once the clear went through");
  assert.equal(r.relaunches(), 0);
  assert.equal(r.refreshes(), 1, "the menu is rebuilt without it");
});

test("forgetting the loaded server records the clear and relaunches: its page is still running, so nothing is cleared yet", async () => {
  const r = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A });
  await r.sw.forget(A);
  assert.deepEqual(r.cleared, [], "a page that still runs could write its storage again");
  assert.equal(r.store.customServer, undefined);
  assert.deepEqual(knownServers(r.store), [B]);
  assert.deepEqual(r.store.pendingClear, [{ origins: [A], keepHosts: ["b.example.com", "codecast.sh"] }]);
  assert.equal(r.relaunches(), 1);
});

test("a removal while the loaded server's clear is waiting runs only its own record", async () => {
  const C = "https://c.example.com";
  const first = rig({ settings: { customServer: A, servers: { [C]: {} } }, current: A });
  await first.sw.forget(A);
  const second = rig({ settings: first.store, current: A });
  await second.sw.forget(C);
  assert.deepEqual(second.cleared, [[C]], "the loaded server's page may still be running");
  assert.deepEqual(second.store.pendingClear.map((record) => record.origins), [[A]]);
});

test("a clear that failed earlier and a removal of the loaded server both wait for the restart", async () => {
  const C = "https://c.example.com";
  const fails = rig({ settings: { customServer: A, servers: { [C]: {} } }, current: A, clear: async () => { throw new Error("busy"); } });
  await fails.sw.forget(C);
  const loaded = rig({ settings: fails.store, current: A });
  await loaded.sw.forget(A);
  assert.deepEqual(loaded.store.pendingClear.map((record) => record.origins), [[C], [A]], "merged, not overwritten");
  assert.deepEqual(loaded.cleared, []);
  assert.equal(loaded.relaunches(), 1);
});

test("a removal reads the settings again after the confirm, so a change made meanwhile is not undone", async () => {
  const C = "https://c.example.com";
  const CONVEX_B = "https://api.b.example.com";
  const r = rig({
    settings: { customServer: A, servers: { [B]: {} } },
    current: A,
    whileAsking: (store) => {
      store.servers = { ...store.servers, [C]: {} };
      store.servers[B] = { access: { origin: B, convex: CONVEX_B, headers: [] } };
    },
  });
  await r.sw.forget(B);
  assert.deepEqual(knownServers(r.store), [C, A], "the server added while the dialog was open stays");
  assert.deepEqual(r.cleared, [[B, CONVEX_B]], "and the Convex address saved meanwhile goes with it");
});

test("a removal of a server that went meanwhile does nothing", async () => {
  const r = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A, whileAsking: (store) => { store.servers = {}; } });
  await r.sw.forget(B);
  assert.deepEqual(r.cleared, []);
  assert.equal(r.store.pendingClear, undefined);
});

test("a clear that fails is told to the person and left to run again at the next start, not thrown", async () => {
  const r = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A, clear: async () => { throw new Error("storage busy"); } });
  await r.sw.forget(B);
  assert.deepEqual(knownServers(r.store), [A], "the server has left the list");
  assert.deepEqual(r.store.pendingClear, [{ origins: [B], keepHosts: ["a.example.com", "codecast.sh"] }], "its record stays");
  const box = r.boxes.at(-1);
  assert.equal(box.type, "warning");
  assert.match(box.message, /b\.example\.com/);
  assert.match(box.detail, /next time/i);
  assert.equal(r.refreshes(), 1);
});

test("a run on the local dev site switches away from it to codecast.sh or a server, and clears the saved choice that would send it back", async () => {
  const settings = { env: "local", servers: { [B]: {} } };
  const toProd = rig({ settings, local: true });
  await toProd.sw.use(null);
  assert.match(toProd.boxes[0].detail, /local\.codecast\.sh/);
  assert.equal(toProd.store.env, undefined);
  assert.equal(toProd.relaunches(), 1);
  const toServer = rig({ settings, local: true });
  await toServer.sw.use(B);
  assert.equal(toServer.store.customServer, B);
  assert.equal(toServer.store.env, undefined);
  assert.equal(toServer.relaunches(), 1);
  const typed = switchPatch({ env: "local", servers: {} }, null);
  assert.ok("env" in typed && typed.env === undefined);
  assert.equal("env" in switchPatch({ customServer: A }, B), false, "a saved choice that is not local is left alone");
});

test("declining the removal clears and forgets nothing", async () => {
  const r = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A, confirm: 0 });
  await r.sw.forget(B);
  assert.deepEqual(r.cleared, []);
  assert.deepEqual(knownServers(r.store), [B, A]);
  await r.sw.forget("https://never.example.com");
  assert.equal(r.boxes.length, 1, "an unknown server asks nothing");
});

test("a Convex origin another server or its Convex uses is not cleared with the server being removed", () => {
  const access = (origin, convex) => ({ origin, convex, headers: [] });
  const settings = { customServer: A, customServerAccess: access(A, CONVEX_A), servers: { [B]: { access: access(B, CONVEX_A) }, "https://c.example.com": { access: access("https://c.example.com", "https://api.c.example.com") } } };
  assert.deepEqual(serverOrigins(settings, B), [B], "A's Convex is the same origin");
  assert.deepEqual(serverOrigins(settings, "https://c.example.com"), ["https://c.example.com", "https://api.c.example.com"]);
  assert.deepEqual(serverOrigins(settings, A), [A], "B's Convex is the same origin");
  assert.deepEqual(serverOrigins({ customServer: A, servers: { [B]: { access: access(B, "https://codecast.sh") } } }, B), [B], "codecast.sh's origin is never cleared by a removal");
});

test("the hosts whose cookies stay are codecast.sh's and every other server's, with their Convex hosts, whatever the port", () => {
  const settings = { customServer: A, customServerAccess: { origin: A, convex: "https://api.shared.example.com:8443", headers: [] }, servers: { [B]: {}, "https://b.example.com:8443": {} } };
  assert.deepEqual([...sharedHosts(settings, B)].sort(), ["a.example.com", "api.shared.example.com", "b.example.com", "codecast.sh"]);
  assert.equal(sharedHosts(settings, A).has("a.example.com"), false);
  assert.equal(sharedHosts({ customServer: A }, A).has("codecast.sh"), true);
});

test("a switch that is declined, refused or not allowed rebuilds the menu, one that relaunches does not", async () => {
  const declined = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A, confirm: 0 });
  await declined.sw.use(B);
  assert.equal(declined.refreshes(), 1, "Electron already ticked B's radio item");
  await declined.sw.use(null);
  assert.equal(declined.refreshes(), 2);
  const env = rig({ settings: { servers: { [B]: {} } }, envUrl: "https://dev.example.com" });
  await env.sw.use(B);
  assert.equal(env.refreshes(), 1);
  const never = rig({ settings: { customServer: A }, current: A });
  await never.sw.use("https://new.example.com");
  assert.equal(never.refreshes(), 1);
  const taken = rig({ settings: { customServer: A, servers: { [B]: {} } }, current: A });
  await taken.sw.use(B);
  assert.equal(taken.relaunches(), 1);
  assert.equal(taken.refreshes(), 0);
});

test("removing a server passes the hosts to spare along with the origins", async () => {
  const seen = [];
  const store = { customServer: A, servers: { [B]: {} } };
  const sw = createServerSwitch({
    BrowserWindow: class extends EventEmitter {},
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    settings: { load: () => store, update: (patch) => Object.assign(store, patch) },
    relaunch() {},
    clearStorage: async (origins, keepHosts) => { seen.push([origins, [...keepHosts].sort()]); },
    current: A,
  });
  await sw.forget(B);
  assert.deepEqual(seen, [[[B], ["a.example.com", "codecast.sh"]]]);
});

test("removing the stored server from the local dev site keeps the saved choice of the local site", async () => {
  const patch = forgetPatch({ env: "local", customServer: A, servers: {} }, A);
  assert.equal("env" in patch, false, "the next start still loads the local site");
  const r = rig({ settings: { env: "local", customServer: A, servers: {} }, current: null, local: true });
  await r.sw.forget(A);
  assert.equal(r.store.env, "local");
  assert.equal(r.store.customServer, undefined);
  assert.equal(r.relaunches(), 0);
  const to = rig({ settings: { env: "local", customServer: A, servers: {} }, current: null, local: true });
  await to.sw.use(null);
  assert.equal(to.store.env, undefined, "a switch still leaves it");
});

test("switching to a listed server drops a waiting record that names it, and clears nothing of it", async () => {
  const r = rig({ settings: { customServer: A, servers: { [B]: {} }, pendingClear: [{ origins: [B], keepHosts: [] }] }, current: A });
  await r.sw.use(B);
  assert.deepEqual(r.cleared, []);
  assert.equal(r.store.pendingClear, undefined);
  assert.equal(r.store.customServer, B);
  assert.equal(r.relaunches(), 1);
});
