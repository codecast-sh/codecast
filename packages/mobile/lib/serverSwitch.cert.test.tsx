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
const native = {
  support: () => ({ fetch: true, socket: true }),
  keep: (...a: unknown[]) => { calls.push(['keep', ...a]); return null; },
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
mock.module('@/lib/popups', () => ({ appAlert: () => {} }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));

let switchServer: typeof import('./serverSwitch').switchServer;
let removeServer: typeof import('./serverSwitch').removeServer;
beforeAll(async () => {
  ({ switchServer, removeServer } = await import('./serverSwitch'));
});

beforeEach(() => {
  values.clear();
  calls.length = 0;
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
