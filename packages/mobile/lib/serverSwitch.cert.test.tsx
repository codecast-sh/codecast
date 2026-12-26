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
let removeFails = false;
let checkReply = { status: 200, headers: {} as Record<string, string>, body: '' };
const native = {
  support: () => ({ fetch: true, socket: true }),
  keep: (...a: unknown[]) => { calls.push(['keep', ...a]); certTried = true; if (keepFails) throw new Error('keychain'); return null; },
  remove: (...a: unknown[]) => { if (removeFails) throw new Error('keychain'); calls.push(['remove', ...a]); },
  check: async () => checkReply,
  arm: () => ({ fetch: true, socket: true }),
  describe: () => null,
  takeRefusal: () => null,
};
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));

const values = new Map<string, string>();
let unreadable = false;
// Which writes fail as well once the certificate could not be written (the undo).
let failsAfterCert: (key: string) => boolean = () => false;
let certTried = false;
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => {
    if (unreadable) throw new Error('locked');
    return values.get(key) ?? null;
  },
  setItem: (key: string, value: string) => {
    if (certTried && failsAfterCert(key)) throw new Error('keychain');
    values.set(key, value);
  },
  deleteItemAsync: async (key: string) => { values.delete(key); },
}));
const alerts: string[][] = [];
mock.module('@/lib/popups', () => ({ appAlert: (...a: string[]) => { alerts.push(a); } }));
mock.module('@/lib/undoBar', () => ({ showNotice: () => {} }));

let switchServer: typeof import('./serverSwitch').switchServer;
let removeServer: typeof import('./serverSwitch').removeServer;
let checkServer: typeof import('./serverSwitch').checkServer;
beforeAll(async () => {
  ({ switchServer, removeServer, checkServer } = await import('./serverSwitch'));
});

beforeEach(() => {
  values.clear();
  calls.length = 0;
  alerts.length = 0;
  keepFails = false;
  removeFails = false;
  unreadable = false;
  certTried = false;
  failsAfterCert = () => false;
});

const keyOf = (url: string) => {
  const ns = JSON.parse(values.get('codecast.servers')!).servers.find((s: { url: string }) => s.url === url).ns;
  return `codecast.server_client_cert.${ns}.${url}`;
};

test('a staged certificate is kept under the key of the server it was added for', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, null, { kind: 'set', handle: 'h1' });
  expect(calls).toEqual([['keep', 'h1', keyOf('https://two.example.com'), 'https://two.example.com']]);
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
  expect(calls).toEqual([['remove', keyOf('https://two.example.com'), 'https://two.example.com']]);
});

test('removing a server removes its identity and not another\'s', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, undefined, null, { kind: 'set', handle: 'h1' });
  await switchServer('https://three.example.com', null);
  const two = keyOf('https://two.example.com');
  calls.length = 0;
  await removeServer('https://two.example.com');
  expect(calls).toEqual([['remove', two, 'https://two.example.com']]);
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

test('a switch whose undo fails too does not claim that nothing changed', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://three.example.com', null);
  keepFails = true;
  failsAfterCert = (key) => key === 'codecast.servers';
  expect(await switchServer('https://two.example.com', null, undefined, null, { kind: 'set', handle: 'h1' })).toBe(false);
  expect(alerts.at(-1)?.[1]).toContain('only part of the change was undone');
  // One value that cannot be put back does not keep the others from it.
  expect(values.get('codecast.server_url')).toBe('https://three.example.com');
});

test('a keychain that cannot be read stops the switch before it writes or deletes anything', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, [{ name: 'X-Old', value: 'old' }]);
  const before = new Map(values);
  unreadable = true;
  expect(await switchServer('https://two.example.com', null, [{ name: 'X-New', value: 'new' }], null, { kind: 'set', handle: 'h1' })).toBe(false);
  unreadable = false;
  expect(values).toEqual(before);
  expect(calls).toEqual([]);
  expect(alerts.at(-1)?.[1]).toContain('Nothing was changed');
});

test('a server whose certificate the keychain keeps stays listed, headers and all', async () => {
  values.set('codecast.server_url', 'https://one.example.com');
  await switchServer('https://two.example.com', null, [{ name: 'X-Gate', value: 'g' }]);
  await switchServer('https://three.example.com', null);
  const before = new Map(values);
  removeFails = true;
  await removeServer('https://two.example.com');
  expect(values).toEqual(before);
  expect(alerts.at(-1)?.[0]).toBe("Couldn't remove the server");
});

test('a check that a login page took to another origin says the access proxy refused it, certificate or not', async () => {
  checkReply = { status: 302, headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login', 'content-type': 'text/html' }, body: '' };
  for (const cert of [{ handle: null, keepStored: true }, { handle: 'h1', keepStored: false }]) {
    expect(await checkServer('https://convex.example.net', [], cert)).toEqual({ ok: false, error: 'The access proxy at convex.example.net refused the app. Check the access headers.' });
  }
  // A redirect inside the server is not the proxy's.
  checkReply = { ...checkReply, headers: { location: '/elsewhere' } };
  expect((await checkServer('https://convex.example.net', [], { handle: null, keepStored: true }) as { error: string }).error).toBe("Couldn't reach a codecast server at convex.example.net");
});
