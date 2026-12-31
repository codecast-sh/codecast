// A refresh token the server refuses signs a person out once, in every window.
//
// On 2026-12-24 two tabs kept offering one dead refresh token about twice a
// second for minutes ("Invalid refresh token"). Signing out removed the tokens
// from localStorage, and the next window to mount copied them back from their
// IndexedDB backup, so the account came and went, and each time it went the
// local cache was deleted with whatever was waiting in it to be sent.
//
// The windows are the ones every codecast page mounts (CodecastAuthRoot over
// the durable storage), two of them over one profile, with the browser's
// storage event relayed between them. Only the network is fake.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import "fake-indexeddb/auto";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.test", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "StorageEvent", "MutationObserver", "localStorage", "sessionStorage", "BroadcastChannel"]) {
  const value = (dom.window as any)[key];
  if (value !== undefined) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// A browser fires a storage event in every other window of the origin. Both
// windows live in this one JSDOM window, so each write is echoed to it.
{
  const proto = dom.window.Storage.prototype;
  const { setItem, removeItem } = proto;
  const relay = (key: string, oldValue: string | null, newValue: string | null) => setTimeout(() => {
    dom.window.dispatchEvent(new dom.window.StorageEvent("storage", { key, oldValue, newValue, storageArea: dom.window.localStorage }));
  }, 0);
  proto.setItem = function (this: Storage, key: string, value: string) {
    const old = this.getItem(key);
    setItem.call(this, key, value);
    if (old !== value) relay(key, old, value);
  };
  proto.removeItem = function (this: Storage, key: string) {
    const old = this.getItem(key);
    removeItem.call(this, key);
    if (old !== null) relay(key, old, null);
  };
}

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { useAuthToken } = await import("@convex-dev/auth/react");
const { CodecastAuthRoot } = await import("../authRoot");
const { authPrincipal } = await import("../authPrincipal");
const { durableAuthStorage, readDurableAuthValue, subscribeAuthStorageWrites } = await import("../durableAuthStorage");
const { AUTH_JWT_STORAGE_KEY: JWT, AUTH_REFRESH_TOKEN_STORAGE_KEY: REFRESH, CONVEX_URL } = await import("../localAuth");

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const issue = (session: string) =>
  `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ sub: `userA|${session}`, iss: `${CONVEX_URL}/site`, aud: "convex", iat: 1, exp: 2 })}.sig`;

let offered: string[] = [];
let refused = true;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith(CONVEX_URL) || !url.includes("/api/action")) return realFetch(input, init);
  const args = JSON.parse(String(init?.body ?? "{}")).args;
  const token = (Array.isArray(args) ? args[0] : args)?.refreshToken;
  offered.push(token);
  await new Promise((r) => setTimeout(r, 5));
  const tokens = refused ? null : { token: issue(`next${offered.length}`), refreshToken: `after-${token}` };
  return new Response(JSON.stringify({ status: "success", value: { tokens }, logLines: [] }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

// Convex confirms a stored token and at once asks for a fresh one, so every
// mount that finds a token refreshes it.
function socket() {
  return {
    address: CONVEX_URL, options: {}, verbose: false, action: async () => null, mutation: async () => null, clearAuth: () => {},
    setAuth: (fetcher: (a: { forceRefreshToken: boolean }) => Promise<unknown>, onChange: (ok: boolean) => void) => {
      onChange(true);
      setTimeout(() => void fetcher({ forceRefreshToken: true }).catch(() => {}), 0);
    },
  } as any;
}

const shown: Record<string, string | null> = {};
function Probe({ id }: { id: string }) {
  shown[id] = useAuthToken();
  return null;
}
let roots: Root[] = [];
function openWindow(id: string) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  act(() => root.render(React.createElement(CodecastAuthRoot, { client: socket() }, React.createElement(Probe, { id }))));
}
// React applies updates when an act ends, so time passes in short ones.
async function settle(ms: number) {
  for (const until = Date.now() + ms; Date.now() < until;) await act(async () => { await new Promise((r) => setTimeout(r, 2)); });
}
// A loaded runner takes far longer than a fixed wait to answer a refresh, so a
// step that depends on the answer waits for what it causes. Past the deadline
// the test's own expectations say what is missing.
async function settleUntil(done: () => boolean) {
  for (const deadline = Date.now() + 4000; !done() && Date.now() < deadline;) await settle(5);
}

let left = 0;
const signedOut = () => left > 0 && localStorage.getItem(REFRESH) === null;
const stop = authPrincipal.subscribe(({ previous }) => { if (previous !== null) left++; });
beforeEach(async () => {
  refused = true;
  // Through the wrapper, so both tiers hold the pair, as in a signed-in tab.
  durableAuthStorage.setItem(REFRESH, "dead");
  durableAuthStorage.setItem(JWT, issue("s0"));
  await settle(20);
  offered = [];
  left = 0;
});
afterEach(async () => {
  for (const root of roots) act(() => root.unmount());
  roots = [];
  await settle(20);
});
afterAll(() => { stop(); globalThis.fetch = realFetch; });

// The window that signs out clears its whole store, synchronously, between
// removing the token from localStorage and deleting the IndexedDB copy. A
// sibling that hears about it meanwhile remounts and reads that copy. Here the
// sibling's read is queued from the write listener, which runs at that point.
function siblingReadsDuringSignOut() {
  return subscribeAuthStorageWrites((key, value) => {
    if (key === JWT && value === null) void durableAuthStorage.getItem(JWT);
  });
}

test("two windows sign out once, though one reads the backup before it is deleted", async () => {
  const stopSibling = siblingReadsDuringSignOut();
  openWindow("one");
  openWindow("two");
  await settleUntil(signedOut);
  // Long enough for a window that restored the token to offer it again.
  await settle(400);
  stopSibling();
  expect(offered.length).toBeLessThanOrEqual(2);
  expect(left).toBe(1);
  expect(shown).toEqual({ one: null, two: null });
});

test("a refused refresh token is gone from every copy", async () => {
  openWindow("one");
  await settleUntil(signedOut);
  await settle(100);
  expect(await durableAuthStorage.getItem(REFRESH)).toBeNull();
  expect(await readDurableAuthValue(REFRESH)).toBeNull();
});

test("signing in again after a refusal works, and its tokens survive a wiped localStorage", async () => {
  openWindow("one");
  await settleUntil(signedOut);
  await settle(100);
  expect(shown.one).toBeNull();
  refused = false;
  await act(async () => {
    durableAuthStorage.setItem(REFRESH, "live");
    durableAuthStorage.setItem(JWT, issue("s1"));
  });
  await settleUntil(() => shown.one !== null && localStorage.getItem(REFRESH) !== "live");
  await settle(100);
  expect(shown.one).not.toBeNull();
  const kept = localStorage.getItem(REFRESH);
  localStorage.clear();
  expect(await durableAuthStorage.getItem(REFRESH)).toBe(kept);
});
