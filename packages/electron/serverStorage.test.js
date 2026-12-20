// Run: node --test packages/electron/serverStorage.test.js
//
// What clearServerStorage asks of a session: every storage type but cookies by
// origin, then only the removed host's own host-only cookies by hand.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { NON_COOKIE_STORAGES, clearServerStorage } = require("./serverStorage");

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

test("only the host's own host-only cookies are removed, each at its own path", async () => {
  const ses = session([
    { name: "a", domain: "a.example.com", hostOnly: true, path: "/" },
    { name: "b", domain: "a.example.com", hostOnly: true, path: "/api" },
    { name: "parent", domain: ".example.com", hostOnly: false, path: "/" },
    { name: "wide", domain: ".a.example.com", hostOnly: false, path: "/" },
  ]);
  await clearServerStorage(ses, ["https://a.example.com"], new Set());
  assert.deepEqual(ses.calls.filter((c) => c[0] === "remove"), [["remove", "https://a.example.com/", "a"], ["remove", "https://a.example.com/api", "b"]]);
});

test("a host to spare keeps its cookies but its storage still goes", async () => {
  const ses = session([{ name: "a", domain: "a.example.com", hostOnly: true, path: "/" }]);
  await clearServerStorage(ses, ["https://a.example.com:8443"], new Set(["a.example.com"]));
  assert.deepEqual(ses.calls.map((c) => c[0]), ["clear"]);
});
