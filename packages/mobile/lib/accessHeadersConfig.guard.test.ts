import { afterAll, describe, expect, mock, test } from 'bun:test';
import { serializeAccessHeaders } from './accessHeaders';
import { setServerSourceHeaders } from './serverSources';

// The boot server's access header names reach the native redirect guard before
// the first request, and the check of the sign-in form names the headers it
// sends while it runs. Names only: the values stay in JS.
const SERVER = 'https://lan.example.com:3210';
const HEADERS = [{ name: 'CF-Access-Client-Id', value: 'id-value-1111' }, { name: 'CF-Access-Client-Secret', value: 'secret-value-2222' }];
const log: string[] = [];
const native = {
  guardHeaders: (origin: string, names: string[]) => { log.push(`guard ${origin} ${names.join(',')}`); return true; },
  support: () => ({ fetch: true, socket: true }),
  arm: () => ({ fetch: true, socket: true }),
  describe: () => null,
  takeRefusal: () => null,
};

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => (key === 'codecast.server_access_headers' ? serializeAccessHeaders(SERVER, HEADERS) : key === 'codecast.server_url' ? SERVER : null),
  setItem: () => {},
  deleteItemAsync: async () => {},
}));

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string) => {
  log.push(`fetch ${input}`);
  return new Response('{}', { headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const config = await import('./accessHeadersConfig');

afterAll(() => {
  globalThis.fetch = realFetch;
  setServerSourceHeaders('', []);
});

describe('the redirect guard on a custom-port server with stored access headers', () => {
  test('names the boot server headers at load, before any request', () => {
    expect(log).toEqual(['guard https://lan.example.com:3210 cf-access-client-id,cf-access-client-secret']);
  });

  test('never hands a value to the module', () => {
    expect(JSON.stringify(log)).not.toContain('1111');
    expect(JSON.stringify(log)).not.toContain('2222');
  });

  test('a check of another server over fetch names its headers while it runs, then lets go', async () => {
    log.length = 0;
    const other = 'https://other.example.com';
    const checked = config.fetchWithHeaders(other, [{ name: 'X-Gate', value: 'gate-value-3333' }], () => {});
    await checked(`${other}/api/query`);
    expect(log).toEqual(['guard https://other.example.com x-gate', `fetch ${other}/api/query`, 'guard https://other.example.com ']);
    expect(JSON.stringify(log)).not.toContain('3333');
  });

  test('a check with no headers names nothing', async () => {
    log.length = 0;
    await config.fetchWithHeaders('https://plain.example.com', [], () => {})('https://plain.example.com/x');
    expect(log).toEqual(['fetch https://plain.example.com/x']);
  });
});
