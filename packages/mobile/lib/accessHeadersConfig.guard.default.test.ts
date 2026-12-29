import { describe, expect, mock, test } from 'bun:test';

// A launch on the build's own server stores and sends no access headers, so it
// names none and the native redirect guard is never installed.
const log: string[] = [];
const native = { guardHeaders: (...a: unknown[]) => { log.push(`guard ${a.join(' ')}`); return true; } };
mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('expo', () => ({ requireOptionalNativeModule: (name: string) => (name === 'CodecastClientCert' ? native : null) }));
mock.module('../modules/codecast-client-cert', () => ({ clientCertNative: native }));
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItem: () => null,
  setItem: () => {},
  deleteItemAsync: async () => {},
}));

const config = await import('./accessHeadersConfig');

describe('the build\'s own server at boot', () => {
  test('names no header and calls no native module', async () => {
    expect(config.BOOT_ACCESS_HEADERS).toEqual([]);
    await config.fetchWithHeaders('https://plain.example.com', [], () => {}, () => (async () => new Response('{}')) as typeof fetch)('https://plain.example.com/x');
    expect(log).toEqual([]);
  });
});
