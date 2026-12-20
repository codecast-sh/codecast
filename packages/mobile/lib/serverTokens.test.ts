// Two servers signed in on one phone: no request to either carries the other's
// token. The app is bound to server A for the run (lib/serverConfig reads the
// selection once); B's session sits in the keychain under B's own keys and is
// never read for a request to A. Every request the phone makes in this run is
// recorded at fetch, the one door out, and searched for B's token.
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';

const A = 'https://convex.a-server.test';
const B = 'https://convex.b-server.test';
// Built at run time: nothing here looks like a credential.
const TOKEN_A = ['jwt', 'for', 'a', 'only'].join('.');
const TOKEN_B = ['jwt', 'for', 'b', 'only'].join('.');
const REFRESH_B = ['refresh', 'for', 'b'].join('-');

const keychain = new Map<string, string>();
const reads: string[] = [];
mock.module('react-native', () => ({ AppState: { addEventListener: () => ({ remove() {} }) }, DevSettings: { reload() {} }, Platform: { OS: 'ios' } }));
mock.module('expo-updates', () => ({ reloadAsync: async () => {} }));
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => { reads.push(key); return keychain.get(key) ?? null; },
  getItemAsync: async (key: string) => { reads.push(key); return keychain.get(key) ?? null; },
  setItem: (key: string, value: string) => void keychain.set(key, value),
  setItemAsync: async (key: string, value: string) => void keychain.set(key, value),
  deleteItemAsync: async (key: string) => void keychain.delete(key),
}));

type Sent = { url: string; headers: Record<string, string>; body: string };
const sent: Sent[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
  sent.push({ url: String(input), headers: { ...(init?.headers ?? {}) }, body: String(init?.body ?? '') });
  return new Response(JSON.stringify({ status: 'success', value: { apiLevel: 1, webOrigin: null } }), { headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

let lib: {
  list: typeof import('./serverList');
  auth: typeof import('./authStorage');
  config: typeof import('./serverConfig');
  switching: typeof import('./serverSwitch');
  convexBrowser: typeof import('convex/browser');
  convexServer: typeof import('convex/server');
};

beforeAll(async () => {
  const list = await import('./serverList');
  const { currentAuthItemKey } = await import('./authStorage');
  // A is the active custom server, B another one in the list; both hold a session.
  keychain.set('codecast.server_url', A);
  keychain.set('codecast.servers', list.serializeServerList(list.withServer(list.withServer({ defaultNs: '', servers: [] }, A, null, 'https://convex.codecast.sh'), B, null, 'https://convex.codecast.sh')));
  for (const [url, jwt, refresh] of [[A, TOKEN_A, 'refresh-a'], [B, TOKEN_B, REFRESH_B]] as const) {
    keychain.set(currentAuthItemKey(list.authStorageKeyFor(url, '__convexAuthJWT')), jwt);
    keychain.set(currentAuthItemKey(list.authStorageKeyFor(url, '__convexAuthRefreshToken')), refresh);
  }
  lib = {
    list,
    auth: await import('./authStorage'),
    config: await import('./serverConfig'),
    switching: await import('./serverSwitch'),
    convexBrowser: await import('convex/browser'),
    convexServer: await import('convex/server'),
  };
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

test('the phone is bound to A and knows B', () => {
  expect(lib.config.BOOT_SERVER.convexUrl).toBe(A);
  expect(lib.config.readServerList().servers.map((s) => s.url)).toEqual([A, B]);
});

test('no request to A carries B\'s token, and none to B carries A\'s', async () => {
  const store = lib.auth.createAuthStorage(
    { getItemAsync: async (k) => keychain.get(k) ?? null, setItemAsync: async () => {}, deleteItemAsync: async () => {} },
    { current: () => 'active', onChange: () => ({ remove() {} }) },
  );
  // What the auth provider does for the server the client is built for: read its
  // own token under the client's namespace, and send it with every call.
  const jwt = await store.getItem(lib.list.authStorageKeyFor(A, '__convexAuthJWT'));
  expect(jwt).toBe(TOKEN_A);
  const http = new lib.convexBrowser.ConvexHttpClient(A);
  http.setAuth(jwt!);
  const ref = lib.convexServer.makeFunctionReference<'query'>('users:getCurrentUser');
  await http.query(ref, {});
  // The sign-in form checks another server while signed in: no token goes with it.
  await lib.switching.checkServer(B);
  await lib.switching.checkServer(A);

  const toA = sent.filter((r) => r.url.startsWith(A));
  const toB = sent.filter((r) => r.url.startsWith(B));
  expect(toA.length).toBeGreaterThan(0);
  expect(toB.length).toBeGreaterThan(0);
  const everything = (rows: Sent[]) => rows.map((r) => `${r.url} ${JSON.stringify(r.headers)} ${r.body}`).join('\n');
  expect(everything(sent)).not.toContain(TOKEN_B);
  expect(everything(sent)).not.toContain(REFRESH_B);
  expect(everything(toB)).not.toContain(TOKEN_A);
  expect(toA.some((r) => JSON.stringify(r.headers).includes(TOKEN_A))).toBe(true);
  // Probing a server never sends a session at all.
  expect(toB.every((r) => !/authorization/i.test(JSON.stringify(r.headers)))).toBe(true);
});

test('the keys a server\'s tokens live under never collide with another\'s', () => {
  const keys = (url: string) => ['__convexAuthJWT', '__convexAuthRefreshToken', '__convexAuthOAuthVerifier'].map((k) => lib.list.authStorageKeyFor(url, k));
  expect(keys(A).filter((k) => keys(B).includes(k))).toEqual([]);
});

test('signing out of A (the library removes A\'s items) leaves B\'s session in place', async () => {
  const store = lib.auth.createAuthStorage(
    { getItemAsync: async (k) => keychain.get(k) ?? null, setItemAsync: async () => {}, deleteItemAsync: async (k) => void keychain.delete(k) },
    { current: () => 'active', onChange: () => ({ remove() {} }) },
  );
  await store.removeItem(lib.list.authStorageKeyFor(A, '__convexAuthJWT'));
  await store.removeItem(lib.list.authStorageKeyFor(A, '__convexAuthRefreshToken'));
  const { otherSignedInServers, hasSession } = await import('./serverSessions');
  const read = (k: string) => keychain.get(k) ?? null;
  expect(hasSession(A, read)).toBe(false);
  expect(hasSession(B, read)).toBe(true);
  expect(otherSignedInServers([A, B], A, read)).toEqual([B]);
});
