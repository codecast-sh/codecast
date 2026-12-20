// Switching reloads only after SecureStore has finished changing the server
// identity. A failed locked boot also reloads after a default selection reads.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const appStateListeners = new Set<(state: string) => void>();
let devReloads = 0;
mock.module('react-native', () => ({
  AppState: {
    addEventListener: (event: string, listener: (state: string) => void) => {
      if (event === 'change') appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
  },
  DevSettings: { reload: () => { devReloads++; } },
  Platform: { OS: 'ios' },
}));

// Every server answers its info query with a stamp of its own. The app's fetch
// is captured when lib/accessHeadersConfig loads, so this stands before any import.
const asked: string[] = [];
globalThis.fetch = (async (input: unknown) => {
  const url = String(input);
  asked.push(url);
  const stamp = url.startsWith('https://one.example.com') ? 'internal.one.test' : 'internal.other.test';
  return new Response(JSON.stringify({ status: 'success', value: { apiLevel: 1, webOrigin: null, serverStamp: stamp } }), { headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

// The notification extension's side of push prefetch (modules/codecast-push-prefetch).
const prefetch = { tokens: [] as Array<string | null>, saved: [] as string[], taken: 0 };
mock.module('@/modules/codecast-push-prefetch', () => ({
  pushPrefetchNative: {
    setToken: (token: string | null) => void prefetch.tokens.push(token),
    writeState: () => true,
    takeAll: () => { prefetch.taken++; return prefetch.saved.splice(0); },
  },
}));

let updateReloads = 0;
mock.module('expo-updates', () => ({ reloadAsync: async () => { updateReloads++; } }));

type PendingDelete = { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void };
const values = new Map<string, string>();
const deletions = new Map<string, PendingDelete>();
let deferDeletes = false;
let serverReadFails = false;
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => {
    if (key === 'codecast.server_url' && serverReadFails) throw new Error('locked');
    return values.get(key) ?? null;
  },
  setItem: (key: string, value: string) => void values.set(key, value),
  deleteItemAsync: (key: string) => {
    if (!deferDeletes) {
      values.delete(key);
      return Promise.resolve();
    }
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    deletions.set(key, { promise, resolve: () => { values.delete(key); resolve(); }, reject });
    return promise;
  },
}));

const alerts: string[] = [];
mock.module('@/lib/popups', () => ({ appAlert: (title: string) => { alerts.push(title); } }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));

let TestRenderer: typeof import('react-test-renderer');
let switchServer: typeof import('./serverSwitch').switchServer;
let removeServer: typeof import('./serverSwitch').removeServer;
let refreshServerStamps: typeof import('./serverSwitch').refreshServerStamps;
let useServerBootRecovery: typeof import('./serverSwitch').useServerBootRecovery;
let BOOT_SERVER: typeof import('./serverConfig').BOOT_SERVER;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  TestRenderer = await import('react-test-renderer');
  ({ switchServer, removeServer, refreshServerStamps, useServerBootRecovery } = await import('./serverSwitch'));
  ({ BOOT_SERVER } = await import('./serverConfig'));
});

beforeEach(() => {
  values.clear();
  deletions.clear();
  alerts.length = 0;
  appStateListeners.clear();
  deferDeletes = false;
  serverReadFails = false;
  updateReloads = 0;
  devReloads = 0;
  BOOT_SERVER.readFailed = false;
  prefetch.tokens.length = 0;
  prefetch.saved.length = 0;
  prefetch.taken = 0;
});

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test('Use codecast.sh waits for both key deletions before reloading and keeps the server it leaves', async () => {
  values.set('codecast.server_url', 'https://convex.example.com');
  values.set('codecast.server_web_origin', 'https://app.example.com');
  values.set('codecast.server_access_headers', 'headers-of-the-custom-server');
  values.set('__convexAuthRefreshToken_httpsconvexexamplecom', 'its-session');
  deferDeletes = true;
  const switching = switchServer(null, null);
  await flush();
  expect([...deletions.keys()].sort()).toEqual(['codecast.server_url', 'codecast.server_web_origin']);
  expect(updateReloads + devReloads).toBe(0);

  deletions.get('codecast.server_url')!.resolve();
  await flush();
  expect(updateReloads + devReloads).toBe(0);
  deletions.get('codecast.server_web_origin')!.resolve();
  await switching;
  await flush();
  expect(updateReloads).toBe(1);
  expect(alerts).toEqual([]);
  // Nothing of the server the phone left is signed out or forgotten: its
  // session, its headers and its list entry (with the cache ns the legacy
  // install already used) all stay.
  expect(values.get('__convexAuthRefreshToken_httpsconvexexamplecom')).toBe('its-session');
  expect(values.get('codecast.server_access_headers')).toBe('headers-of-the-custom-server');
  expect(JSON.parse(values.get('codecast.servers')!).servers).toEqual([{ url: 'https://convex.example.com', webOrigin: 'https://app.example.com', ns: '' }]);
});

test('a custom server with no web origin waits for the old origin deletion', async () => {
  values.set('codecast.server_web_origin', 'https://old.example.com');
  deferDeletes = true;
  const switching = switchServer('https://convex.example.com', null);
  await flush();
  expect(values.get('codecast.server_url')).toBe('https://convex.example.com');
  expect(values.get('codecast.server_web_origin')).toBe('https://old.example.com');
  expect(updateReloads + devReloads).toBe(0);

  deletions.get('codecast.server_web_origin')!.resolve();
  await switching;
  await flush();
  expect(values.has('codecast.server_web_origin')).toBe(false);
  expect(updateReloads).toBe(1);
});

test('switching between two custom servers touches only the list and the active pointer', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  values.set('__convexAuthRefreshToken_httpsoneexamplecom', 'one');
  values.set('__convexAuthRefreshToken_httpstwoexamplecom', 'two');
  await switchServer('https://two.example.com', null);
  expect(values.get('codecast.server_url')).toBe('https://two.example.com');
  expect(values.get('__convexAuthRefreshToken_httpsoneexamplecom')).toBe('one');
  expect(values.get('__convexAuthRefreshToken_httpstwoexamplecom')).toBe('two');
  const list = JSON.parse(values.get('codecast.servers')!);
  expect(list.servers.map((s: { url: string }) => s.url)).toEqual(['https://one.example.com', 'https://two.example.com']);
  expect(new Set(list.servers.map((s: { ns: string }) => s.ns)).size).toBe(2);
  expect(updateReloads).toBe(1);
});

test('a rejected deletion alerts and never reloads', async () => {
  deferDeletes = true;
  const switching = switchServer(null, null);
  await flush();
  deletions.get('codecast.server_web_origin')!.resolve();
  deletions.get('codecast.server_url')!.reject(new Error('keychain unavailable'));
  await switching;
  await flush();
  expect(alerts).toEqual(["Couldn't switch server"]);
  expect(updateReloads + devReloads).toBe(0);
});

test('a default selection resolved before the health gate mounts still reloads', async () => {
  BOOT_SERVER.readFailed = true;
  function Health() {
    useServerBootRecovery();
    return null;
  }
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { renderer = TestRenderer.create(<Health />); });
  await flush();
  expect(updateReloads).toBe(1);
  expect(appStateListeners.size).toBe(0);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('a still-locked read waits for active recovery', async () => {
  BOOT_SERVER.readFailed = true;
  serverReadFails = true;
  function Health() {
    useServerBootRecovery();
    return null;
  }
  let renderer!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { renderer = TestRenderer.create(<Health />); });
  expect(updateReloads).toBe(0);
  expect(appStateListeners.size).toBe(1);
  serverReadFails = false;
  await TestRenderer.act(async () => {
    for (const listener of [...appStateListeners]) listener('active');
    await flush();
  });
  expect(updateReloads).toBe(1);
  expect(appStateListeners.size).toBe(0);
  await TestRenderer.act(async () => { renderer.unmount(); });
});

test('removing a server takes its access headers out of the keychain with it', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, [{ name: 'CF-Access-Client-Id', value: 'header-value' }]);
  const list = JSON.parse(values.get('codecast.servers')!);
  const ns = list.servers.find((s: { url: string }) => s.url === 'https://two.example.com').ns;
  const headersKey = `codecast.server_access_headers.${ns}`;
  expect(values.has(headersKey)).toBe(true);
  // Back on the first server; the second is signed out and forgotten.
  await removeServer('https://two.example.com');
  expect(values.has(headersKey)).toBe(false);
  expect([...values.keys()].filter((k) => k.startsWith('codecast.server_access_headers'))).toEqual([]);
  expect(JSON.parse(values.get('codecast.servers')!).servers.map((s: { url: string }) => s.url)).toEqual(['https://one.example.com']);
});

test('a server that does not delete its headers stays on the list, so they are not orphaned', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, [{ name: 'CF-Access-Client-Id', value: 'header-value' }]);
  deferDeletes = true;
  const removing = removeServer('https://two.example.com');
  await flush();
  const pending = [...deletions.entries()].find(([k]) => k.startsWith('codecast.server_access_headers'))!;
  pending[1].reject(new Error('keychain unavailable'));
  await removing;
  expect(alerts).toEqual(["Couldn't remove the server"]);
  expect(JSON.parse(values.get('codecast.servers')!).servers.map((s: { url: string }) => s.url)).toEqual(['https://one.example.com', 'https://two.example.com']);
});

test('an address that reads as codecast.sh to the app is never made the server', async () => {
  for (const url of ['https://convex-codecast.sh', 'https://convexco.de/castsh']) {
    await switchServer(url, null);
    expect(alerts).toEqual(["Can't use that server"]);
    alerts.length = 0;
    expect(values.has('codecast.server_url')).toBe(false);
    expect(values.has('codecast.servers')).toBe(false);
  }
  expect(updateReloads + devReloads).toBe(0);
});

test('switching to another server stops the extension and drops what it saved for the old one', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  prefetch.saved.push('{"conversation_id":"jx7abc","messages":[{"from":"the old server"}]}');
  await switchServer('https://two.example.com', null);
  expect(prefetch.tokens).toEqual([null]);
  expect(prefetch.saved).toEqual([]);
  expect(prefetch.taken).toBe(1);
  expect(updateReloads).toBe(1);
});

test('saving the same server again keeps the extension\'s rows for it', async () => {
  values.set('codecast.server_url', BOOT_SERVER.convexUrl);
  prefetch.saved.push('{"conversation_id":"jx7abc","messages":[{"from":"this server"}]}');
  await switchServer(BOOT_SERVER.convexUrl === 'https://convex.codecast.sh' ? null : BOOT_SERVER.convexUrl, null);
  expect(prefetch.tokens).toEqual([]);
  expect(prefetch.saved.length).toBe(1);
});

test('the stamp a server reports is kept on its list entry, and a server added before stamps is asked once', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, 'internal.two.test:3210');
  expect(JSON.parse(values.get('codecast.servers')!).servers.find((s: { url: string }) => s.url === 'https://two.example.com').stamp).toBe('internal.two.test:3210');
  // The first server never reported one: the next launch asks it.
  asked.length = 0;
  await refreshServerStamps();
  // The boot server (the build's own here) and the added server with no stamp are asked; the stamped one is not.
  expect(asked.some((u) => u.startsWith('https://one.example.com'))).toBe(true);
  expect(asked.some((u) => u.startsWith('https://two.example.com'))).toBe(false);
  expect(JSON.parse(values.get('codecast.servers')!).servers.find((s: { url: string }) => s.url === 'https://one.example.com').stamp).toBe('internal.one.test');
});

// A stored list this build cannot read (a newer build's) is the only record of
// the servers it holds: nothing here may overwrite it from what was derived.
test('a stored list this build cannot read is never rewritten, whatever is switched to or removed', async () => {
  const newer = JSON.stringify({ v: 2, defaultNs: '', servers: [{ url: 'https://one.example.com', ns: '' }, { url: 'https://two.example.com', ns: 'two' }] });
  values.set('codecast.servers', newer);
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', 'https://app.two.example.com', undefined, 'internal.two.test');
  expect(values.get('codecast.servers')).toBe(newer);
  expect(values.get('codecast.server_url')).toBe('https://two.example.com');
  await removeServer('https://three.example.com');
  expect(values.get('codecast.servers')).toBe(newer);
  await switchServer(null, null);
  expect(values.get('codecast.servers')).toBe(newer);
});

test('an address that reads as codecast.sh to the app is never made the server', async () => {
  for (const url of ['https://convex-codecast.sh', 'https://convexco.de/castsh']) {
    await switchServer(url, null);
    expect(alerts).toEqual(["Can't use that server"]);
    alerts.length = 0;
    expect(values.has('codecast.server_url')).toBe(false);
    expect(values.has('codecast.servers')).toBe(false);
  }
  expect(updateReloads + devReloads).toBe(0);
});

test('switching to another server stops the extension and drops what it saved for the old one', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  prefetch.saved.push('{"conversation_id":"jx7abc","messages":[{"from":"the old server"}]}');
  await switchServer('https://two.example.com', null);
  expect(prefetch.tokens).toEqual([null]);
  expect(prefetch.saved).toEqual([]);
  expect(prefetch.taken).toBe(1);
  expect(updateReloads).toBe(1);
});

test('saving the same server again keeps the extension\'s rows for it', async () => {
  values.set('codecast.server_url', BOOT_SERVER.convexUrl);
  prefetch.saved.push('{"conversation_id":"jx7abc","messages":[{"from":"this server"}]}');
  await switchServer(BOOT_SERVER.convexUrl === 'https://convex.codecast.sh' ? null : BOOT_SERVER.convexUrl, null);
  expect(prefetch.tokens).toEqual([]);
  expect(prefetch.saved.length).toBe(1);
});

test('the stamp a server reports is kept on its list entry, and a server added before stamps is asked once', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, 'internal.two.test:3210');
  expect(JSON.parse(values.get('codecast.servers')!).servers.find((s: { url: string }) => s.url === 'https://two.example.com').stamp).toBe('internal.two.test:3210');
  // The first server never reported one: the next launch asks it.
  asked.length = 0;
  await refreshServerStamps();
  // The boot server (the build's own here) and the added server with no stamp are asked; the stamped one is not.
  expect(asked.some((u) => u.startsWith('https://one.example.com'))).toBe(true);
  expect(asked.some((u) => u.startsWith('https://two.example.com'))).toBe(false);
  expect(JSON.parse(values.get('codecast.servers')!).servers.find((s: { url: string }) => s.url === 'https://one.example.com').stamp).toBe('internal.one.test');
});
