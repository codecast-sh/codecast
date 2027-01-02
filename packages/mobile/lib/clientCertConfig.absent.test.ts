import { afterAll, describe, expect, mock, test } from 'bun:test';
import { certRefusalOf } from './clientCert';

// A binary built before the certificate module existed, running this JS: the
// form shows no certificate row and every request is exactly what it was.

const SERVER = 'https://convex.example.com';
const writes: string[] = [];
const requested: unknown[][] = [];

const OS = (globalThis as { __CERT_TEST_OS?: string }).__CERT_TEST_OS ?? 'ios';
mock.module('react-native', () => ({ Platform: { OS } }));
mock.module('expo', () => ({ requireOptionalNativeModule: () => null }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => (key === 'codecast.server_url' ? SERVER : null),
  setItem: (key: string) => writes.push(key),
  deleteItemAsync: async () => {},
}));

const realFetch = globalThis.fetch;
const nativeFetch = (async (...args: unknown[]) => {
  requested.push(args);
  return new Response('<html>No required SSL certificate was sent</html>', { status: 400, headers: { 'content-type': 'text/html' } });
}) as typeof fetch;
globalThis.fetch = nativeFetch;

const config = await import('./clientCertConfig');
const headers = await import('./accessHeadersConfig');

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('a binary without the certificate module', () => {
  test('has no certificate row and arms nothing', () => {
    expect(config.clientCertSupported()).toBe(false);
    expect(config.BOOT_CLIENT_CERT).toEqual({ armed: false, info: null, held: false });
    expect(config.storedClientCert(SERVER)).toBeNull();
    expect(config.certLayerForCheck(SERVER, { handle: null, keepStored: true })).toBeNull();
  });

  test('saving, removing and forgetting do nothing', () => {
    config.storeClientCert(SERVER, { kind: 'set', handle: 'h1' });
    config.storeClientCert(SERVER, { kind: 'remove' });
    config.forgetClientCert(SERVER);
    expect(writes).toEqual([]);
    return expect(config.stageClientCert('file:///x.p12', 'pw')).rejects.toBeDefined();
  });

  test('requests and sockets are the ones the app always made', async () => {
    headers.installServerFetch();
    const res = await fetch(`${SERVER}/api/query`);
    // nginx\'s page comes back as a page: nothing here reads it.
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('No required SSL certificate was sent');
    expect(requested).toHaveLength(1);
    class Fake { args: unknown[]; constructor(...a: unknown[]) { this.args = a; } addEventListener() {} }
    const Ctor = headers.serverWebSocket(Fake as unknown as typeof WebSocket)!;
    expect(new Ctor('wss://convex.example.com/sync')).toBeInstanceOf(Fake);
    expect(certRefusalOf(await fetch(`${SERVER}/x`).then(() => null, (e) => e))).toBeNull();
  });
});
