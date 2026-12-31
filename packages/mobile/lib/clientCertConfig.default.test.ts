import { describe, expect, mock, test } from 'bun:test';

// A launch on the build's own server, after a reload that left the native side
// armed for a self-hosted one: it must say so, or that server's identity keeps
// being presented.
const calls: unknown[][] = [];
const native = {
  support: () => ({ fetch: true, socket: true }),
  arm: (...a: unknown[]) => { calls.push(['arm', ...a]); return { fetch: true, socket: true }; },
  describe: () => ({ subject: 'x', issuer: 'y', notBefore: 1, notAfter: 2 }),
  takeRefusal: () => null,
};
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

const config = await import('./clientCertConfig');

describe('the build\'s own server at boot', () => {
  test('disarms the native side and presents nothing', () => {
    expect(calls).toEqual([['arm', '', null]]);
    expect(config.BOOT_CLIENT_CERT).toEqual({ armed: false, info: null, held: false });
  });
});
