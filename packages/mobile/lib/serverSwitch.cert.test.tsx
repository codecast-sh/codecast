// What switching and removing a server do to its client certificate.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';

mock.module('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  DevSettings: { reload: () => {} },
  Platform: { OS: 'ios' },
}));
globalThis.fetch = (async () => new Response('{}')) as typeof fetch;
mock.module('@/modules/codecast-push-prefetch', () => ({
  pushPrefetchNative: { setToken: () => {}, writeState: () => true, takeAll: () => [] },
}));
mock.module('@/lib/cacheFiles', () => ({ deleteCacheFiles: async () => {} }));
mock.module('expo-updates', () => ({ reloadAsync: async () => {} }));

const calls: unknown[][] = [];
let keepFails = false;
const native = {
  support: () => ({ fetch: true, socket: true }),
  keep: (...a: unknown[]) => { calls.push(['keep', ...a]); if (keepFails) throw new Error('keychain'); return null; },
  remove: (...a: unknown[]) => { calls.push(['remove', ...a]); },
  arm: () => ({ fetch: true, socket: true }),
  describe: () => null,
  takeRefusal: () => null,
};
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));

const values = new Map<string, string>();
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => void values.set(key, value),
  deleteItemAsync: async (key: string) => { values.delete(key); },
}));
const alerts: string[][] = [];
mock.module('@/lib/popups', () => ({ appAlert: (...a: string[]) => { alerts.push(a); } }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));

let switchServer: typeof import('./serverSwitch').switchServer;
let removeServer: typeof import('./serverSwitch').removeServer;
beforeAll(async () => {
  ({ switchServer, removeServer } = await import('./serverSwitch'));
});

beforeEach(() => {
  values.clear();
  calls.length = 0;
  alerts.length = 0;
  keepFails = false;
});

const keyOf = (url: string) => {
  const ns = JSON.parse(values.get('codecast.servers')!).servers.find((s: { url: string }) => s.url === url).ns;
  return `codecast.server_client_cert.${ns}`;
};

test('a staged certificate is kept under the key of the server it was added for', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, null, { kind: 'set', handle: 'h1' });
  expect(calls).toEqual([['keep', 'h1', keyOf('https://two.example.com')]]);
});

test('switching with no certificate change touches no identity', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null);
  await switchServer('https://one.example.com', null, undefined, null, null);
  expect(calls).toEqual([]);
});

test('removing the certificate in the form removes only that server\'s identity', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, null, { kind: 'remove' });
  expect(calls).toEqual([['remove', keyOf('https://two.example.com')]]);
});

test('removing a server removes its identity and not another\'s', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, null, { kind: 'set', handle: 'h1' });
  await switchServer('https://three.example.com', null);
  const two = keyOf('https://two.example.com');
  calls.length = 0;
  await removeServer('https://two.example.com');
  expect(calls).toEqual([['remove', two]]);
});

test('the build\'s own server is never given an identity', async () => {
  await switchServer(null, null, undefined, null, { kind: 'set', handle: 'h1' });
  expect(calls).toEqual([]);
});

test('a certificate that cannot be written leaves the list, the selection and the headers as they were, and says so', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://three.example.com', null);
  const listBefore = values.get('codecast.servers');
  const urlBefore = values.get('codecast.server_url');
  const headersBefore = [...values.keys()].filter((k) => k.startsWith('codecast.server_access_headers'));
  keepFails = true;
  const ok = await switchServer('https://two.example.com', 'https://web.example.com', [{ name: 'X-Gate', value: 'g' }], null, { kind: 'set', handle: 'h1' });
  expect(ok).toBe(false);
  expect(values.get('codecast.servers')).toBe(listBefore);
  expect(values.get('codecast.server_url')).toBe(urlBefore);
  expect([...values.keys()].filter((k) => k.startsWith('codecast.server_access_headers'))).toEqual(headersBefore);
  expect(alerts.at(-1)).toEqual(["Couldn't switch server", 'The phone could not save the certificate. Nothing was changed. Try again.']);
});

test('a failed certificate write puts back the access headers a listed server already had', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, [{ name: 'X-Old', value: 'old' }]);
  const key = [...values.keys()].find((k) => k.startsWith('codecast.server_access_headers'))!;
  const before = values.get(key);
  keepFails = true;
  expect(await switchServer('https://two.example.com', null, [{ name: 'X-New', value: 'new' }], null, { kind: 'set', handle: 'h1' })).toBe(false);
  expect(values.get(key)).toBe(before);
});

test('a switch that wrote everything says so', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  expect(await switchServer('https://two.example.com', null, undefined, null, { kind: 'set', handle: 'h1' })).toBe(true);
  expect(alerts).toEqual([]);
});

test('an address the app refuses reports a failed switch, so a staged certificate is kept', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  expect(await switchServer('https://convex-codecast.sh', null, undefined, null, { kind: 'set', handle: 'h1' })).toBe(false);
  expect(calls).toEqual([]);
  expect(alerts.at(-1)?.[0]).toBe("Can't use that server");
});
