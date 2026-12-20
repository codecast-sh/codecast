// Two servers signed in on one phone: no request to either carries the other's
// token, and no two servers read the same keychain item. The keys are the real
// ConvexAuthProvider's: each test mounts it for a server the way app/_layout
// does (storageNamespace from the list) and records which items it reads.
//
// The library's default namespace is the server URL with every non-alphanumeric
// character removed, so https://convex-codecast.sh and https://convexco.de/castsh
// share an item with https://convex.codecast.sh unless the app gives them their own.
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React from 'react';

const DEFAULT = 'https://convex.codecast.sh';
const A = 'https://convex.a-server.test';
const B = 'https://convex.b-server.test';
const LOOKALIKE_LEGACY = 'https://convex-codecast.sh';
const LOOKALIKE_LISTED = 'https://convexco.de/castsh';
// Built at run time: nothing here looks like a credential.
const TOKEN_A = ['jwt', 'for', 'a', 'only'].join('.');
const TOKEN_B = ['jwt', 'for', 'b', 'only'].join('.');
const TOKEN_DEFAULT = ['jwt', 'for', 'codecast'].join('.');
const REFRESH_A = ['refresh', 'for', 'a'].join('-');
const REFRESH_B = ['refresh', 'for', 'b'].join('-');
const REFRESH_DEFAULT = ['refresh', 'for', 'codecast'].join('-');

const keychain = new Map<string, string>();
mock.module('react-native', () => ({ AppState: { addEventListener: () => ({ remove() {} }) }, DevSettings: { reload() {} }, Platform: { OS: 'ios' } }));
mock.module('expo-updates', () => ({ reloadAsync: async () => {} }));
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));
mock.module('@/modules/codecast-push-prefetch', () => ({ pushPrefetchNative: null }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => keychain.get(key) ?? null,
  getItemAsync: async (key: string) => keychain.get(key) ?? null,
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
  sessions: typeof import('./serverSessions');
  convexBrowser: typeof import('convex/browser');
  convexServer: typeof import('convex/server');
  provider: typeof import('@convex-dev/auth/react');
  renderer: typeof import('react-test-renderer');
};

// The phone's list: the build's own server, A (active) and B added through the
// list, a legacy custom server whose URL collides with the build's own, and a
// listed server that does too (what a list written by hand or by an older
// build could hold).
function phoneList() {
  return lib.list.resolveServerList(JSON.stringify({
    v: 1,
    defaultNs: 'default',
    servers: [
      { url: A, ns: 'a' },
      { url: B, ns: 'b' },
      { url: LOOKALIKE_LEGACY, ns: '' },
      { url: LOOKALIKE_LISTED, ns: 'lk' },
    ],
  }), null, null, DEFAULT);
}

const namespaceFor = (url: string) => lib.list.authNamespaceOf(phoneList(), url === DEFAULT ? null : url, DEFAULT);

/** The auth items the real provider touches when mounted for `url`, and what it
 *  does with the tokens it finds. `store` is the app's token store over the shared keychain. */
async function mountProvider(url: string, namespace: string) {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).window ??= globalThis;
  const reads: string[] = [];
  const removed: string[] = [];
  const inner = lib.auth.createAuthStorage(
    { getItemAsync: async (k) => keychain.get(k) ?? null, setItemAsync: async (k, v) => void keychain.set(k, v), deleteItemAsync: async (k) => void keychain.delete(k) },
    { current: () => 'active', onChange: () => ({ remove() {} }) },
  );
  const storage = {
    getItem: (k: string) => { reads.push(k); return inner.getItem(k); },
    setItem: inner.setItem,
    removeItem: (k: string) => { removed.push(k); return inner.removeItem(k); },
  };
  const setAuthCalls: Array<{ fetchToken: (a: { forceRefreshToken: boolean }) => Promise<string | null> }> = [];
  const client: any = {
    address: url,
    options: {},
    action: async () => ({}),
    setAuth: (fetchToken: any) => void setAuthCalls.push({ fetchToken }),
    clearAuth: () => {},
  };
  let actions: any = null;
  const Probe = () => {
    actions = lib.provider.useAuthActions();
    return null;
  };
  const { act } = lib.renderer;
  let tree!: import('react-test-renderer').ReactTestRenderer;
  await act(async () => {
    tree = lib.renderer.create(
      React.createElement(lib.provider.ConvexAuthProvider, { client, storage, storageNamespace: namespace }, React.createElement(Probe)),
    );
  });
  return {
    reads,
    removed,
    token: async () => (setAuthCalls.length ? setAuthCalls[0].fetchToken({ forceRefreshToken: false }) : null),
    signOut: async () => { await act(async () => { await actions.signOut(); }); },
    unmount: () => act(async () => { tree.unmount(); }),
  };
}

const authKeys = (reads: string[]) => reads.filter((k) => k.startsWith('__convexAuth'));
const setTokens = (namespace: string, jwt: string, refresh: string) => {
  keychain.set(lib.auth.currentAuthItemKey(lib.list.authStorageKeyFor(namespace, '__convexAuthJWT')), jwt);
  keychain.set(lib.auth.currentAuthItemKey(lib.list.authStorageKeyFor(namespace, '__convexAuthRefreshToken')), refresh);
};

beforeAll(async () => {
  keychain.set('codecast.server_url', A);
  const list = await import('./serverList');
  keychain.set('codecast.servers', JSON.stringify({ v: 1, defaultNs: 'default', servers: [{ url: A, ns: 'a' }, { url: B, ns: 'b' }, { url: LOOKALIKE_LEGACY, ns: '' }, { url: LOOKALIKE_LISTED, ns: 'lk' }] }));
  lib = {
    list,
    auth: await import('./authStorage'),
    config: await import('./serverConfig'),
    switching: await import('./serverSwitch'),
    sessions: await import('./serverSessions'),
    convexBrowser: await import('convex/browser'),
    convexServer: await import('convex/server'),
    provider: await import('@convex-dev/auth/react'),
    renderer: await import('react-test-renderer'),
  };
  setTokens(namespaceFor(DEFAULT), TOKEN_DEFAULT, REFRESH_DEFAULT);
  setTokens(namespaceFor(A), TOKEN_A, REFRESH_A);
  setTokens(namespaceFor(B), TOKEN_B, REFRESH_B);
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

test('the phone is bound to A, knows B, and gives the provider A\'s own namespace', () => {
  expect(lib.config.BOOT_SERVER.convexUrl).toBe(A);
  expect(lib.config.readServerList().servers.map((s) => s.url)).toEqual([A, B, LOOKALIKE_LEGACY, LOOKALIKE_LISTED]);
  expect(lib.config.BOOT_SERVER.authNamespace).toBe(namespaceFor(A));
  // app/_layout hands exactly that to the provider the library would otherwise key by URL.
  expect(readFileSync(new URL('../app/_layout.tsx', import.meta.url), 'utf8')).toContain('storageNamespace={BOOT_SERVER.authNamespace}');
});

test('no two servers, lookalike addresses included, read the same keychain item through the real provider', async () => {
  const servers = [DEFAULT, A, B, LOOKALIKE_LEGACY, LOOKALIKE_LISTED];
  const itemsOf = new Map<string, string[]>();
  for (const url of servers) {
    const mounted = await mountProvider(url, namespaceFor(url));
    itemsOf.set(url, authKeys(mounted.reads));
    await mounted.unmount();
  }
  for (const url of servers) expect(itemsOf.get(url)!.length).toBeGreaterThan(0);
  const all = servers.flatMap((url) => itemsOf.get(url)!);
  expect(new Set(all).size).toBe(all.length);
  // What the app reads for itself (the cache owner, sign-in state, sessions list) is the same item.
  const jwtOf = (url: string) => itemsOf.get(url)!.find((k) => k.startsWith('__convexAuthJWT'));
  expect(jwtOf(DEFAULT)).toBe(lib.list.authStorageKeyFor(namespaceFor(DEFAULT), '__convexAuthJWT'));
  expect(jwtOf(A)).toBe(lib.list.authStorageKeyFor(lib.config.BOOT_SERVER.authNamespace, '__convexAuthJWT'));
});

test('a lookalike of codecast.sh never reads codecast.sh\'s session, and is not shown as signed in', async () => {
  const read = (k: string) => keychain.get(k) ?? null;
  const own = await mountProvider(DEFAULT, namespaceFor(DEFAULT));
  expect(await own.token()).toBe(TOKEN_DEFAULT);
  await own.unmount();
  for (const url of [LOOKALIKE_LEGACY, LOOKALIKE_LISTED]) {
    const lookalike = await mountProvider(url, namespaceFor(url));
    expect(await lookalike.token()).toBeNull();
    await lookalike.unmount();
    expect(lib.sessions.hasSession(namespaceFor(url), read)).toBe(false);
  }
  expect(lib.sessions.hasSession(namespaceFor(DEFAULT), read)).toBe(true);
});

test('no request to A carries B\'s token, and none to B carries A\'s', async () => {
  // What the auth provider does for the server the client is built for: read its
  // own token under its own namespace, and send it with every call.
  const mounted = await mountProvider(A, lib.config.BOOT_SERVER.authNamespace);
  const jwt = await mounted.token();
  await mounted.unmount();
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
  for (const secret of [TOKEN_B, REFRESH_B, TOKEN_DEFAULT, REFRESH_DEFAULT]) expect(everything(sent)).not.toContain(secret);
  expect(everything(toB)).not.toContain(TOKEN_A);
  expect(toA.some((r) => JSON.stringify(r.headers).includes(TOKEN_A))).toBe(true);
  // Probing a server never sends a session at all.
  expect(toB.every((r) => !/authorization/i.test(JSON.stringify(r.headers)))).toBe(true);
});

test('signing out of A (the real provider removes A\'s items) leaves every other server\'s session in place', async () => {
  const mounted = await mountProvider(A, lib.config.BOOT_SERVER.authNamespace);
  await mounted.signOut();
  await mounted.unmount();
  expect(authKeys(mounted.removed).sort()).toEqual([
    lib.list.authStorageKeyFor(namespaceFor(A), '__convexAuthJWT'),
    lib.list.authStorageKeyFor(namespaceFor(A), '__convexAuthRefreshToken'),
  ].sort());
  const read = (k: string) => keychain.get(k) ?? null;
  const list = phoneList();
  expect(lib.sessions.hasSession(namespaceFor(A), read)).toBe(false);
  expect(lib.sessions.hasSession(namespaceFor(B), read)).toBe(true);
  expect(lib.sessions.hasSession(namespaceFor(DEFAULT), read)).toBe(true);
  expect(lib.sessions.otherSignedInServers(list, [A, B, DEFAULT], A, DEFAULT, read)).toEqual([B, DEFAULT]);
});
