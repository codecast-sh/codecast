// Run: node --test packages/electron/serverStorage.test.js
//
// What clearServerStorage asks of a session: every storage type but cookies by
// origin, then only the removed host's own cookies by hand (host-only ones and
// ones set with Domain=<the host>), and the pending-clear records that carry a
// removal over a restart.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { NON_COOKIE_STORAGES, clearServerStorage, pendingClears, pendingClearPatch, settlePendingClears } = require("./serverStorage");

function session(jar) {
  const calls = [];
  return {
    calls,
    clearStorageData: async (opts) => { calls.push(["clear", opts]); },
    cookies: {
      get: async (filter) => { calls.push(["get", filter]); return jar.filter((c) => (!filter.domain || c.domain.replace(/^\./, "") === filter.domain) && (!filter.name || c.name === filter.name) && (!filter.url || c.domain.replace(/^\./, "") === new URL(filter.url).hostname)); },
      remove: async (url, name) => { calls.push(["remove", url, name]); },
    },
  };
}

test("clearing never names cookies in the origin filter, and lists every other storage type", async () => {
  const ses = session([]);
  await clearServerStorage(ses, ["https://a.example.com"], new Set());
  assert.deepEqual(ses.calls[0], ["clear", { origin: "https://a.example.com", storages: NON_COOKIE_STORAGES }]);
  assert.equal(NON_COOKIE_STORAGES.includes("cookies"), false);
  assert.deepEqual([...NON_COOKIE_STORAGES].sort(), ["cachestorage", "filesystem", "indexdb", "localstorage", "serviceworkers", "shadercache"]);
});

test("only the host's own cookies are removed, each at its own path, and a parent domain's stay", async () => {
  const ses = session([
    { name: "a", domain: "a.example.com", hostOnly: true, path: "/" },
    { name: "b", domain: "a.example.com", hostOnly: true, path: "/api" },
    { name: "parent", domain: ".example.com", hostOnly: false, path: "/" },
    { name: "wide", domain: ".a.example.com", hostOnly: false, path: "/" },
  ]);
  await clearServerStorage(ses, ["https://a.example.com"], new Set());
  // `wide` is Domain=a.example.com: stored as .a.example.com, sent to the host and its subdomains, and set by access proxies.
  assert.deepEqual(ses.calls.filter((c) => c[0] === "remove"), [["remove", "https://a.example.com/", "a"], ["remove", "https://a.example.com/api", "b"], ["remove", "https://a.example.com/", "wide"]]);
});

test("a kept subdomain protects the Domain= cookie it would be sent, and the host-only ones still go", async () => {
  const jar = [
    { name: "a", domain: "a.example.com", hostOnly: true, path: "/" },
    { name: "wide", domain: ".a.example.com", hostOnly: false, path: "/" },
    { name: "deep", domain: ".b.a.example.com", hostOnly: false, path: "/" },
  ];
  const ses = session(jar);
  await clearServerStorage(ses, ["https://a.example.com"], new Set(["api.a.example.com"]));
  assert.deepEqual(ses.calls.filter((c) => c[0] === "remove"), [["remove", "https://a.example.com/", "a"]], "wide reaches api.a.example.com, deep is a subdomain's own");
  const other = session(jar);
  await clearServerStorage(other, ["https://a.example.com"], new Set(["example.com", "ba.example.com"]));
  assert.deepEqual(other.calls.filter((c) => c[0] === "remove").map((c) => c[2]), ["a", "wide"], "a host that only shares a suffix, or the parent, keeps nothing");
});

test("a Domain= cookie shares its name with a parent domain's, so it is left", async () => {
  const ses = session([{ name: "sid", domain: ".a.example.com", hostOnly: false, path: "/" }]);
  const get = ses.cookies.get;
  // A url finds the parent's cookie of that name too, as Chromium does.
  ses.cookies.get = async (filter) => (filter.url ? [{ name: "sid", domain: ".example.com", hostOnly: false, path: "/" }] : get(filter));
  await clearServerStorage(ses, ["https://a.example.com"], new Set());
  assert.deepEqual(ses.calls.filter((c) => c[0] === "remove"), []);
});

test("a host-only cookie that shares its name with a Domain= one is left when a subdomain stays", async () => {
  // remove(url, "sid") takes both: the Domain= one reaches api.a.example.com, which stays.
  const ses = session([
    { name: "sid", domain: "a.example.com", hostOnly: true, path: "/" },
    { name: "sid", domain: ".a.example.com", hostOnly: false, path: "/" },
    { name: "gone", domain: "a.example.com", hostOnly: true, path: "/" },
  ]);
  await clearServerStorage(ses, ["https://a.example.com"], new Set(["api.a.example.com"]));
  assert.deepEqual(ses.calls.filter((c) => c[0] === "remove"), [["remove", "https://a.example.com/", "gone"]]);
});

test("a host to spare keeps its cookies but its storage still goes", async () => {
  const ses = session([{ name: "a", domain: "a.example.com", hostOnly: true, path: "/" }]);
  await clearServerStorage(ses, ["https://a.example.com:8443"], new Set(["a.example.com"]));
  assert.deepEqual(ses.calls.map((c) => c[0]), ["clear"]);
});

const A = "https://a.example.com";
const B = "https://b.example.com";
const store = (initial = {}) => {
  const settings = { ...initial };
  return { settings, file: { load: () => settings, update: (patch) => Object.assign(settings, patch) } };
};

test("a pending clear keeps only well formed https origins and host names, whatever the file holds", () => {
  assert.deepEqual(pendingClears({}), []);
  assert.deepEqual(pendingClears({ pendingClear: "x" }), []);
  assert.deepEqual(pendingClears({ pendingClear: [null, 3, { origins: "x" }, { origins: ["http://a.example.com", "nope", A], keepHosts: ["codecast.sh", 4, ""] }, { origins: [] }] }), [{ origins: [A], keepHosts: ["codecast.sh"] }]);
});

test("a new pending clear is added to the ones already waiting, and the same one twice is one", () => {
  const first = { origins: [A], keepHosts: ["codecast.sh"] };
  const second = { origins: [B], keepHosts: ["a.example.com"] };
  assert.deepEqual(pendingClearPatch({}, first), { pendingClear: [first] });
  assert.deepEqual(pendingClearPatch({ pendingClear: [first] }, second), { pendingClear: [first, second] });
  assert.deepEqual(pendingClearPatch({ pendingClear: [first] }, { origins: [A], keepHosts: ["codecast.sh"] }), { pendingClear: [first] });
});

test("a pending clear is dropped from settings only once its clear went through", async () => {
  const first = { origins: [A], keepHosts: ["codecast.sh"] };
  const second = { origins: [B], keepHosts: [] };
  const { settings, file } = store({ pendingClear: [first, second] });
  const seen = [];
  const failed = await settlePendingClears({ settings: file, log() {}, clearStorage: async (origins, keep) => { seen.push([origins, [...keep]]); if (origins[0] === A) throw new Error("busy"); } });
  assert.equal(failed, 1);
  assert.deepEqual(seen, [[[A], ["codecast.sh"]], [[B], []]], "one failing record does not stop the next");
  assert.deepEqual(settings.pendingClear, [first], "the failed one waits for the next start");
  assert.equal(await settlePendingClears({ settings: file, clearStorage: async () => {} }), 0);
  assert.equal(settings.pendingClear, undefined);
});

test("settling only one record leaves the others for the next start", async () => {
  const first = { origins: [A], keepHosts: [] };
  const second = { origins: [B], keepHosts: [] };
  const { settings, file } = store({ pendingClear: [first, second] });
  const seen = [];
  await settlePendingClears({ settings: file, only: second, clearStorage: async (origins) => { seen.push(origins); } });
  assert.deepEqual(seen, [[B]]);
  assert.deepEqual(settings.pendingClear, [first]);
});

test("a record added while a clear runs is not lost when the finished one is dropped", async () => {
  const first = { origins: [A], keepHosts: [] };
  const added = { origins: [B], keepHosts: [] };
  const { settings, file } = store({ pendingClear: [first] });
  await settlePendingClears({ settings: file, clearStorage: async () => { Object.assign(settings, pendingClearPatch(settings, added)); } });
  assert.deepEqual(settings.pendingClear, [added]);
});

test("settings that cannot be written leave the record to run again, without throwing", async () => {
  const first = { origins: [A], keepHosts: [] };
  const settings = { pendingClear: [first] };
  const logged = [];
  const failed = await settlePendingClears({ settings: { load: () => settings, update: () => { throw new Error("disk full"); } }, log: (...args) => logged.push(args), clearStorage: async () => {} });
  assert.equal(failed, 1);
  assert.equal(logged.length, 1);
});

test("a waiting record is checked against the settings of now: origins in use are left, hosts in use are kept", async () => {
  const record = { origins: [A, B], keepHosts: ["codecast.sh"] };
  const { settings, file } = store({ pendingClear: [record] });
  const seen = [];
  const inUse = () => ({ origins: new Set([B]), hosts: new Set(["b.example.com", "a.example.com"]) });
  await settlePendingClears({ settings: file, inUse, clearStorage: async (origins, keep) => { seen.push([origins, [...keep].sort()]); } });
  assert.deepEqual(seen, [[[A], ["a.example.com", "b.example.com", "codecast.sh"]]], "B is listed again, and a server on A's host keeps the cookies");
  assert.equal(settings.pendingClear, undefined);
});

test("a record whose every origin is in use again is dropped without a clear", async () => {
  const { settings, file } = store({ pendingClear: [{ origins: [A], keepHosts: [] }] });
  const seen = [];
  await settlePendingClears({ settings: file, inUse: () => ({ origins: new Set([A]), hosts: new Set(["a.example.com"]) }), clearStorage: async (origins) => { seen.push(origins); } });
  assert.deepEqual(seen, []);
  assert.equal(settings.pendingClear, undefined);
});

test("settling the records that satisfy `where` leaves the others", async () => {
  const first = { origins: [A], keepHosts: [] };
  const second = { origins: [B], keepHosts: [] };
  const { settings, file } = store({ pendingClear: [first, second] });
  const seen = [];
  await settlePendingClears({ settings: file, where: (record) => record.origins.includes(B), clearStorage: async (origins) => { seen.push(origins); } });
  assert.deepEqual(seen, [[B]]);
  assert.deepEqual(settings.pendingClear, [first]);
});
