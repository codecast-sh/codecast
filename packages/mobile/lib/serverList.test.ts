import { expect, test } from 'bun:test';
import {
  authStorageKeyFor,
  findServer,
  nsOf,
  resolveServerList,
  scopedKey,
  serializeServerList,
  withServer,
  withoutServer,
} from './serverList';

const DEFAULT = 'https://convex.codecast.sh';
const OWN = 'https://convex.example.com';
const OTHER = 'https://codecast.corp.test';

test('an install with no list and no custom server lists nothing and keeps the legacy keys', () => {
  const list = resolveServerList(null, null, null, DEFAULT);
  expect(list).toEqual({ defaultNs: '', servers: [] });
  expect(nsOf(list, null, DEFAULT)).toBe('');
  expect(scopedKey('last_verified_principal', '')).toBe('last_verified_principal');
});

test('a legacy single custom server becomes the first entry and keeps the legacy cache and keys', () => {
  const list = resolveServerList(null, OWN, 'https://app.example.com/', DEFAULT);
  expect(list.servers).toEqual([{ url: OWN, webOrigin: 'https://app.example.com', ns: '' }]);
  expect(nsOf(list, OWN, DEFAULT)).toBe('');
  // The build's own server moves to a fresh ns, so it cannot read the custom server's cache.
  expect(list.defaultNs).not.toBe('');
  expect(nsOf(list, DEFAULT, DEFAULT)).toBe(list.defaultNs);
});

test('a legacy server equal to the build default is not a custom one', () => {
  expect(resolveServerList(null, `${DEFAULT}/`, null, DEFAULT)).toEqual({ defaultNs: '', servers: [] });
});

test('adding servers gives each its own ns and survives a round trip', () => {
  let list = resolveServerList(null, null, null, DEFAULT);
  list = withServer(list, OWN, 'https://app.example.com', DEFAULT);
  list = withServer(list, OTHER, null, DEFAULT);
  const nses = list.servers.map((s) => s.ns);
  expect(new Set([list.defaultNs, ...nses]).size).toBe(3);
  expect(resolveServerList(serializeServerList(list), null, null, DEFAULT)).toEqual(list);
});

test('adding the same address again changes nothing but a newly reported web origin', () => {
  const once = withServer({ defaultNs: '', servers: [] }, OWN, null, DEFAULT);
  expect(withServer(once, `${OWN}/`, null, DEFAULT)).toBe(once);
  expect(findServer(withServer(once, OWN, 'https://app.example.com', DEFAULT), OWN)?.webOrigin).toBe('https://app.example.com');
});

test('the build default is never listed and a removed server frees its entry', () => {
  const base = { defaultNs: '', servers: [] };
  expect(withServer(base, DEFAULT, null, DEFAULT)).toBe(base);
  const list = withServer(base, OWN, null, DEFAULT);
  expect(withoutServer(list, OWN).servers).toEqual([]);
});

test('a stored list that repeats an ns, or does not parse, is not trusted', () => {
  const clash = JSON.stringify({ v: 1, defaultNs: '', servers: [{ url: OWN, ns: 'a' }, { url: OTHER, ns: 'a' }] });
  expect(resolveServerList(clash, OWN, null, DEFAULT).servers[0].ns).toBe('');
  expect(resolveServerList('{nope', null, null, DEFAULT)).toEqual({ defaultNs: '', servers: [] });
});

test('every server keeps its tokens under its own keychain key', () => {
  const a = authStorageKeyFor(OWN, '__convexAuthJWT');
  const b = authStorageKeyFor(OTHER, '__convexAuthJWT');
  expect(a).toBe('__convexAuthJWT_httpsconvexexamplecom');
  expect(a).not.toBe(b);
});
