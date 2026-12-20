// An install from before the server list reads, after this change, exactly the
// keychain items and cache files it wrote before: nobody is signed out, no cache
// goes cold, no unsent message is left behind. The literals below are what
// upstream/main wrote and read (lib/serverConfig, accessHeadersConfig, auth,
// the store's idbCache.native, the auth library's own default namespace), so a
// refactor that renames one fails here instead of on somebody's phone.
import { beforeAll, expect, mock, test } from 'bun:test';
import { cacheFileName, pickCacheStorage } from '@codecast/web/store/cacheNamespace';

const DEFAULT = 'https://convex.codecast.sh';
const OWN = 'https://convex.example.com';

const keychain = new Map<string, string>();
mock.module('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
  getItem: (key: string) => keychain.get(key) ?? null,
  setItem: (key: string, value: string) => void keychain.set(key, value),
  deleteItemAsync: async (key: string) => void keychain.delete(key),
}));

// The single-custom-server install this file boots as: the address and web
// origin under their old keys, and no list.
keychain.set('codecast.server_url', OWN);
keychain.set('codecast.server_web_origin', 'https://app.example.com');

let config: typeof import('./serverConfig');
let list: typeof import('./serverList');
beforeAll(async () => {
  config = await import('./serverConfig');
  list = await import('./serverList');
});

const kv = { default: { file: 'original' }, SQLiteStorage: class { constructor(readonly file: string) {} } };

// What a pre-change app opened for the cache and the pending-input journal.
function cacheFiles(ns: string) {
  const { storage, pending } = pickCacheStorage(kv as never, ns) as { storage: { file: string }; pending: { file: string } };
  return { cache: storage.file, pending: pending.file };
}

test('a single legacy custom-server install keeps its tokens, principal, headers, cache and pending-input files', () => {
  // What this run booted on: the stored address and web origin, no list.
  expect(config.BOOT_SERVER).toMatchObject({ convexUrl: OWN, custom: true, webOrigin: 'https://app.example.com', readFailed: false, ns: '' });
  expect(config.BOOT_SERVER.authNamespace).toBe(OWN);
  expect(list.authStorageKeyFor(config.BOOT_SERVER.authNamespace, '__convexAuthRefreshToken')).toBe('__convexAuthRefreshToken_httpsconvexexamplecom');
  expect(list.authStorageKeyFor(config.BOOT_SERVER.authNamespace, '__convexAuthJWT')).toBe('__convexAuthJWT_httpsconvexexamplecom');
  expect(list.scopedKey('last_verified_principal', config.BOOT_SERVER.ns)).toBe('last_verified_principal');
  expect(list.scopedKey('codecast.server_access_headers', config.BOOT_SERVER.ns)).toBe('codecast.server_access_headers');
  expect(cacheFiles(config.BOOT_SERVER.ns)).toEqual({ cache: 'original', pending: 'codecast-pending-input' });
  // codecast.sh moves aside to its own ns, but its tokens are where they were.
  const l = config.readServerList();
  expect(l.defaultNs).not.toBe('');
  expect(list.authStorageKeyFor(list.authNamespaceOf(l, null, DEFAULT), '__convexAuthRefreshToken')).toBe('__convexAuthRefreshToken_httpsconvexcodecastsh');
  // Nothing was written by reading it: the old keys are all the phone has until something is switched.
  expect([...keychain.keys()].sort()).toEqual(['codecast.server_url', 'codecast.server_web_origin']);
});

test('a codecast.sh-only install keeps its tokens, principal, cache and pending-input files', () => {
  // The same phone with the custom server taken out of the keychain: the build's own server alone.
  keychain.delete('codecast.server_url');
  keychain.delete('codecast.server_web_origin');
  const l = config.readServerList();
  expect(l).toEqual({ defaultNs: '', servers: [] });
  const ns = list.nsOf(l, null, DEFAULT);
  expect(ns).toBe('');
  // The auth library's own default namespace for the address its client is built on.
  const authNs = list.authNamespaceOf(l, null, DEFAULT);
  expect(list.authStorageKeyFor(authNs, '__convexAuthRefreshToken')).toBe('__convexAuthRefreshToken_httpsconvexcodecastsh');
  expect(list.authStorageKeyFor(authNs, '__convexAuthJWT')).toBe('__convexAuthJWT_httpsconvexcodecastsh');
  expect(list.scopedKey('last_verified_principal', ns!)).toBe('last_verified_principal');
  expect(list.scopedKey('codecast.server_access_headers', ns!)).toBe('codecast.server_access_headers');
  expect(cacheFileName('codecast-store', ns!)).toBe('codecast-store');
  expect(cacheFiles(ns!)).toEqual({ cache: 'original', pending: 'codecast-pending-input' });
  // Reading the list wrote nothing: the address key stays unset for the build's own server.
  expect([...keychain.keys()]).toEqual([]);
  expect(list.stampOf(l, null, DEFAULT)).toBe('convex.codecast.sh');
});
