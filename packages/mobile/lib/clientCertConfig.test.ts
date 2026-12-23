import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { serializeServerList } from './serverList';
import { certRefusalOf } from './clientCert';

const SERVER = 'https://convex.example.com';
const OTHER = 'https://other.example.org';
const KEY = 'codecast.server_client_cert.convexexamplecom';
const OTHER_KEY = 'codecast.server_client_cert.otherexampleorg';
const LIST = serializeServerList({
  defaultNs: 'default',
  servers: [
    { url: SERVER, webOrigin: null, ns: 'convexexamplecom' },
    { url: OTHER, webOrigin: null, ns: 'otherexampleorg' },
  ],
});
const INFO = { subject: 'Alice Phone', issuer: 'Example CA', notBefore: 1, notAfter: 2 };

const calls: unknown[][] = [];
let refusal: 'required' | 'rejected' | null = null;
let hooks = { fetch: true, socket: true };
const native = {
  support: () => hooks,
  stage: async () => ({ handle: 'h1', info: INFO }),
  discard: (...a: unknown[]) => calls.push(['discard', ...a]),
  discardFile: async (...a: unknown[]) => { calls.push(['discardFile', ...a]); },
  keep: (...a: unknown[]) => { calls.push(['keep', ...a]); return INFO; },
  describe: (key: string) => (key === KEY ? INFO : null),
  remove: (...a: unknown[]) => calls.push(['remove', ...a]),
  arm: (...a: unknown[]) => { calls.push(['arm', ...a]); return hooks; },
  armCheck: (...a: unknown[]) => calls.push(['armCheck', ...a]),
  disarmCheck: (...a: unknown[]) => calls.push(['disarmCheck', ...a]),
  takeRefusal: () => { const r = refusal; refusal = null; return r; },
};

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => (key === 'codecast.server_url' ? SERVER : key === 'codecast.servers' ? LIST : null),
  setItem: () => {},
  deleteItemAsync: async () => {},
}));

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new TypeError('Network request failed'); }) as typeof fetch;

const config = await import('./clientCertConfig');
const headers = await import('./accessHeadersConfig');

beforeEach(() => {
  calls.length = 0;
  refusal = null;
  hooks = { fetch: true, socket: true };
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('the boot server', () => {
  test('is armed for its exact https origin and its own key before any request', () => {
    expect(config.BOOT_CLIENT_CERT.armed).toBe(true);
    expect(config.BOOT_CLIENT_CERT.info).toEqual(INFO);
  });

  test('the sign-in form reads what is stored under that server\'s key only', () => {
    expect(config.storedClientCert(SERVER)).toEqual(INFO);
    expect(config.storedClientCert(OTHER)).toBeNull();
    // A server the list does not hold has no key, so reads nothing.
    expect(config.storedClientCert('https://unlisted.example.net')).toBeNull();
  });
});

describe('connecting', () => {
  test('keeps a staged identity under the server\'s own key', () => {
    config.storeClientCert(OTHER, { kind: 'set', handle: 'h7' });
    expect(calls).toEqual([['keep', 'h7', OTHER_KEY]]);
  });

  test('removes only the stored one when asked, and touches nothing otherwise', () => {
    config.storeClientCert(SERVER, { kind: 'remove' });
    config.storeClientCert(SERVER, null);
    config.storeClientCert(null, { kind: 'remove' });
    config.storeClientCert('https://unlisted.example.net', { kind: 'remove' });
    expect(calls).toEqual([['remove', KEY]]);
  });

  test('removing a server removes its identity and no other', () => {
    config.forgetClientCert(OTHER);
    config.forgetClientCert('https://unlisted.example.net');
    expect(calls).toEqual([['remove', OTHER_KEY]]);
  });
});

describe('a binary that cannot present one for every kind of request', () => {
  test('shows no certificate row when either hook is missing', () => {
    expect(config.clientCertSupported()).toBe(true);
    hooks = { fetch: true, socket: false };
    expect(config.clientCertSupported()).toBe(false);
    hooks = { fetch: false, socket: true };
    expect(config.clientCertSupported()).toBe(false);
  });
});

describe('a check in the form', () => {
  test('presents the identity held for the typed address only while it runs', () => {
    const layer = config.certLayerForCheck(SERVER, { handle: 'h1', keepStored: false });
    expect(calls).toEqual([['armCheck', SERVER, 'h1', null]]);
    layer?.done();
    expect(calls.at(-1)).toEqual(['disarmCheck', SERVER]);
  });

  test('falls back to the one stored for that server unless the form removed it', () => {
    config.certLayerForCheck(OTHER, { handle: null, keepStored: true });
    config.certLayerForCheck(OTHER, { handle: null, keepStored: false });
    expect(calls).toEqual([['armCheck', OTHER, null, OTHER_KEY], ['armCheck', OTHER, null, null]]);
  });

  test('never offers a certificate over http', () => {
    expect(config.certLayerForCheck('http://192.168.1.5:3210', { handle: 'h1', keepStored: true })).toBeNull();
    expect(calls).toEqual([]);
  });

  test('names a refusal in the check', async () => {
    refusal = 'required';
    const layer = config.certLayerForCheck(SERVER, { handle: null, keepStored: true })!;
    const err = await layer.wrap(async () => { throw new TypeError('Network request failed'); })(`${SERVER}/api/query`).catch((e: unknown) => e);
    expect(certRefusalOf(err)).toBe('required');
  });
});

describe('the app\'s own requests to the boot server', () => {
  test('a refusal surfaces as a notice and a TypeError, whatever the access headers did', async () => {
    const seen: string[] = [];
    const off = config.onClientCertRefused((kind) => seen.push(kind));
    headers.installServerFetch();
    refusal = 'rejected';
    const err = await fetch(`${SERVER}/api/query`).catch((e) => e);
    off();
    expect(err).toBeInstanceOf(TypeError);
    expect(certRefusalOf(err)).toBe('rejected');
    expect(seen).toEqual(['rejected']);
  });

  test('a failure that is not the certificate keeps its own error', async () => {
    const err = await fetch(`${SERVER}/api/query`).catch((e) => e);
    expect(certRefusalOf(err)).toBeNull();
    expect(String(err)).toContain('Network request failed');
  });

  test('a request to another origin asks nothing of the native layer', async () => {
    refusal = 'required';
    const err = await fetch('https://elsewhere.example.com/x').catch((e) => e);
    expect(certRefusalOf(err)).toBeNull();
    expect(refusal).toBe('required');
  });

  test('the socket the Convex client gets still carries its arguments', () => {
    class FakeSocket {
      args: unknown[];
      constructor(...args: unknown[]) { this.args = args; }
      addEventListener() {}
    }
    const Ctor = headers.serverWebSocket(FakeSocket as unknown as typeof WebSocket)!;
    const ws = new Ctor('wss://convex.example.com/api/1.36.1/sync') as unknown as FakeSocket;
    expect(ws.args[0]).toBe('wss://convex.example.com/api/1.36.1/sync');
  });
});
