import { afterAll, describe, expect, mock, test } from 'bun:test';

// A server list that cannot be read: every short name is built from the active
// address alone, so two addresses can share one (it is made of the letters and
// digits of the host). The native stand-in below keeps what the module keeps,
// the identity and the origin it was kept for, and answers as the native side
// does: an item of another origin is none. What these tests check is that this
// file always says which origin it is asking about.
const A = 'https://convex-a.example.com';
const B = 'https://convex.a-example.com';
const IP_A = 'https://192.168.1.11';
const IP_B = 'https://192.168.11.1';
const INFO = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: 1, notAfter: 2 };

const values = new Map<string, string>([['codecast.server_url', A], ['codecast.servers', '{"v":2,"unreadable":true}']]);
const keychain = new Map<string, { origin: string | null; info: typeof INFO }>();
const native = {
  support: () => ({ fetch: true, socket: true }),
  keep: (_handle: string, key: string, origin?: string) => {
    keychain.set(key, { origin: origin ?? null, info: INFO });
    return INFO;
  },
  describe: (key: string, origin?: string) => {
    const item = keychain.get(key);
    return item && item.origin !== null && item.origin === origin ? item.info : null;
  },
  remove: (key: string, origin?: string) => {
    const item = keychain.get(key);
    if (!item || item.origin === null || item.origin === origin) keychain.delete(key);
  },
  arm: () => ({ fetch: true, socket: true }),
  cleanPicked: () => 0,
  takeRefusal: () => null,
};

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  deleteItemAsync: async (key: string) => { values.delete(key); },
}));

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new TypeError('Network request failed'); }) as typeof fetch;
const config = await import('./clientCertConfig');
const { serverKeyOf } = await import('./serverList');

afterAll(() => {
  globalThis.fetch = realFetch;
});

function switchTo(url: string) {
  values.set('codecast.server_url', url);
}

describe('two addresses whose short names are the same', () => {
  test('keep an item each: saving the second leaves the first', () => {
    // The premise: these are the same short name.
    expect(serverKeyOf(A)).toBe(serverKeyOf(B));
    config.storeClientCert(A, { kind: 'set', handle: 'h1' });
    switchTo(B);
    config.storeClientCert(B, { kind: 'set', handle: 'h2' });
    expect([...keychain.values()].map((item) => item.origin)).toEqual([A, B]);
    expect(config.storedClientCert(B)).toEqual(INFO);
    switchTo(A);
    expect(config.storedClientCert(A)).toEqual(INFO);
    keychain.clear();
    switchTo(A);
  });

  test('a certificate kept for one is not read for the other after a switch', () => {
    config.storeClientCert(A, { kind: 'set', handle: 'h1' });
    expect(config.storedClientCert(A)).toEqual(INFO);
    switchTo(B);
    expect(config.storedClientCert(B)).toBeNull();
    expect(config.storedCertDraft(B)).toEqual({ saved: null, locked: false, staged: null, removed: false });
    switchTo(A);
    expect(config.storedClientCert(A)).toEqual(INFO);
  });

  test('removing the other server leaves it', () => {
    switchTo(B);
    config.forgetClientCert(B);
    switchTo(A);
    expect(config.storedClientCert(A)).toEqual(INFO);
    config.forgetClientCert(A);
    expect(config.storedClientCert(A)).toBeNull();
  });

  test('the same holds for addresses made of the same digits', () => {
    keychain.clear();
    switchTo(IP_A);
    config.storeClientCert(IP_A, { kind: 'set', handle: 'h1' });
    expect(config.storedClientCert(IP_A)).toEqual(INFO);
    switchTo(IP_B);
    expect(config.storedClientCert(IP_B)).toBeNull();
  });
});
