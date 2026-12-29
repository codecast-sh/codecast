import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { serializeAccessHeaders } from './accessHeaders';
import { serverImageSource, serverWebSource, setServerSourceHeaders } from './serverSources';

const SERVER = 'https://convex.example.com';
const HEADERS = [{ name: 'P-Access-Token-Id', value: 'token-id-1' }, { name: 'P-Access-Token', value: 'token-secret-abcdef' }];

mock.module('react-native', () => ({ Platform: { OS: 'android' } }));
const guarded: unknown[] = [];
const native = { guardHeaders: (...a: unknown[]) => { guarded.push(a); return true; } };
mock.module('expo', () => ({ requireOptionalNativeModule: () => native }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));

mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: (key: string) => (key === 'codecast.server_access_headers' ? serializeAccessHeaders(SERVER, HEADERS) : key === 'codecast.server_url' ? SERVER : null),
  setItem: () => {},
  deleteItemAsync: async () => {},
}));

const realFetch = globalThis.fetch;
const seen: { input: unknown; init?: { headers?: Record<string, string> } }[] = [];
const nativeFetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
  seen.push({ input, init });
  return new Response('<html>Forbidden</html>', { status: 403, headers: { 'content-type': 'text/html' } });
}) as typeof fetch;
globalThis.fetch = nativeFetch;

const config = await import('./accessHeadersConfig');

beforeEach(() => {
  seen.length = 0;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  setServerSourceHeaders('', []);
});

describe('accessHeadersConfig on Android', () => {
  test('leaves the native global fetch referentially unwrapped', () => {
    config.installServerFetch();
    expect(globalThis.fetch).toBe(nativeFetch);
  });

  test('returns the native socket constructor unchanged', () => {
    class FakeSocket {
      addEventListener() {}
    }
    const Native = FakeSocket as unknown as typeof WebSocket;
    expect(config.serverWebSocket(Native)).toBe(Native);
  });

  test('leaves image and WebView source headers absent', () => {
    expect(config.BOOT_ACCESS_HEADERS).toEqual(HEADERS);
    expect(serverImageSource(`${SERVER}/api/storage/x`)).toEqual({ uri: `${SERVER}/api/storage/x` });
    expect(serverWebSource(`${SERVER}/cli/a/slug`)).toEqual({ uri: `${SERVER}/cli/a/slug` });
  });

  test('names no header to the native redirect guard', async () => {
    await expect(config.fetchWithHeaders(SERVER, HEADERS, () => {})(`${SERVER}/api/query`)).rejects.toThrow(TypeError);
    expect(guarded).toEqual([]);
  });

  test('the sign-in check fetch sends no access headers but still classifies a denial', async () => {
    const denied: number[] = [];
    const checked = config.fetchWithHeaders(SERVER, HEADERS, (status) => denied.push(status));
    await expect(checked(`${SERVER}/api/query`, { headers: { 'X-Own': '1' } })).rejects.toThrow(TypeError);
    expect(seen).toHaveLength(1);
    expect(seen[0].init?.headers).toEqual({ 'X-Own': '1' });
    expect(JSON.stringify(seen[0].init)).not.toContain('token-secret-abcdef');
    expect(denied).toEqual([403]);
  });
});
