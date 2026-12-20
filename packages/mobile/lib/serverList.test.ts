import { expect, test } from 'bun:test';
import {
  authNamespaceOf,
  authStorageKeyFor,
  findServer,
  isStoredServerList,
  nsOf,
  resolveServerList,
  scopedKey,
  serializeServerList,
  serverAddRefusal,
  stampOf,
  serverKeyOf,
  stampRefusal,
  UNLISTED_CACHE_NS,
  withServer,
  withStamp,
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

// A list this build cannot read (a repeated ns, an unknown version from a newer
// build an OTA rolled back past) says nothing about who holds the legacy cache
// "" and its unsent pending-input rows. Reading it as absent would hand them to
// whichever server is active, so the active server gets a key of its own and the
// stored list is left to the build that wrote it.
test('a stored list that repeats an ns, or does not parse, fails closed: no server takes the legacy ns', () => {
  const clash = JSON.stringify({ v: 1, defaultNs: '', servers: [{ url: OWN, ns: 'a' }, { url: OTHER, ns: 'a' }] });
  const newer = JSON.stringify({ v: 2, defaultNs: '', servers: [{ url: OWN, ns: '' }] });
  for (const raw of [clash, newer, '{nope', 'null']) {
    const list = resolveServerList(raw, OWN, null, DEFAULT);
    expect(isStoredServerList(raw, DEFAULT)).toBe(false);
    expect(list.servers).toHaveLength(1);
    expect(list.servers[0].url).toBe(OWN);
    expect(list.servers[0].ns).toMatch(/^[a-z0-9]{1,48}$/);
    expect(list.servers[0].ns).not.toBe('');
    expect(list.defaultNs).not.toBe('');
    expect(list.defaultNs).not.toBe(list.servers[0].ns);
    // The same unreadable list gives the same keys on every launch, so a warm cache stays warm.
    expect(resolveServerList(raw, OWN, null, DEFAULT)).toEqual(list);
  }
  const onDefault = resolveServerList('{nope', null, null, DEFAULT);
  expect(onDefault.servers).toEqual([]);
  expect(onDefault.defaultNs).not.toBe('');
  // No list stored at all is the install from before the list, and keeps its keys.
  expect(resolveServerList(null, OWN, null, DEFAULT).servers[0].ns).toBe('');
  expect(resolveServerList('', null, null, DEFAULT)).toEqual({ defaultNs: '', servers: [] });
});

// The cache ns of an address the list refused. `https://unlisted` is a legal
// server whose key is "unlisted": the stand-in must never be that.
test('the ns a refused server gets is one no listed server can have', () => {
  const unlisted = withServer(resolveServerList(null, null, null, DEFAULT), 'https://unlisted', null, DEFAULT);
  expect(unlisted.servers[0].ns).toBe(serverKeyOf('https://unlisted'));
  expect(UNLISTED_CACHE_NS).not.toBe(unlisted.servers[0].ns);
  const raw = JSON.stringify({ v: 1, defaultNs: '', servers: [{ url: OWN, ns: UNLISTED_CACHE_NS }] });
  expect(isStoredServerList(raw, DEFAULT)).toBe(false);
});

test('every server keeps its tokens under its own keychain key', () => {
  let list = resolveServerList(null, null, null, DEFAULT);
  list = withServer(list, OWN, null, DEFAULT);
  list = withServer(list, OTHER, null, DEFAULT);
  const keys = [DEFAULT, OWN, OTHER].map((url) => authStorageKeyFor(authNamespaceOf(list, url, DEFAULT), '__convexAuthJWT'));
  expect(new Set(keys).size).toBe(3);
  // The build's own server keeps the library's URL-derived key, so existing sign-ins carry over.
  expect(keys[0]).toBe('__convexAuthJWT_httpsconvexcodecastsh');
});

test('an added server never gets a key the URL could produce', () => {
  const list = withServer(resolveServerList(null, null, null, DEFAULT), OWN, null, DEFAULT);
  const ns = authNamespaceOf(list, OWN, DEFAULT);
  expect(ns).toBe(`srv${list.servers[0].ns}`);
  expect(ns.startsWith('https')).toBe(false);
  expect(authNamespaceOf(list, null, DEFAULT)).toBe(DEFAULT);
});

test('the legacy custom server keeps the library\'s URL-derived keys, so nobody is signed out', () => {
  const list = resolveServerList(null, OWN, null, DEFAULT);
  expect(authNamespaceOf(list, OWN, DEFAULT)).toBe(OWN);
  expect(authStorageKeyFor(authNamespaceOf(list, OWN, DEFAULT), '__convexAuthJWT')).toBe('__convexAuthJWT_httpsconvexexamplecom');
});

// https://convex-codecast.sh and https://convexco.de/castsh become the same
// letters as https://convex.codecast.sh once the library strips punctuation.
const LOOKALIKES = ['https://convex-codecast.sh', 'https://convexco.de/castsh'];

test('a lookalike of the build\'s own server cannot be added, and is never given its keys', () => {
  const base = resolveServerList(null, null, null, DEFAULT);
  for (const url of LOOKALIKES) {
    expect(serverAddRefusal(base, url, DEFAULT)).toContain('convex.codecast.sh');
    expect(withServer(base, url, null, DEFAULT)).toBe(base);
  }
  expect(serverAddRefusal(base, OWN, DEFAULT)).toBeNull();
  expect(serverAddRefusal(base, `${DEFAULT}/`, DEFAULT)).toBeNull();
});

test('a lookalike of the legacy custom server cannot be added either', () => {
  const list = resolveServerList(null, 'https://convex.corp.test', null, DEFAULT);
  expect(serverAddRefusal(list, 'https://convex-corp.test', DEFAULT)).toContain('convex.corp.test');
  expect(withServer(list, 'https://convex-corp.test', null, DEFAULT)).toBe(list);
  expect(serverAddRefusal(list, 'https://convex.corp.test', DEFAULT)).toBeNull();
});

test('a legacy custom server that collides with the build\'s own at boot starts signed out', () => {
  const list = resolveServerList(null, 'https://convex-codecast.sh', null, DEFAULT);
  const ns = authNamespaceOf(list, 'https://convex-codecast.sh', DEFAULT);
  expect(ns).not.toBe('https://convex-codecast.sh');
  expect(authStorageKeyFor(ns, '__convexAuthJWT')).not.toBe(authStorageKeyFor(DEFAULT, '__convexAuthJWT'));
  expect(authNamespaceOf(list, 'https://unlisted.example.org', DEFAULT)).not.toBe(authNamespaceOf(list, 'https://convex-codecast.sh', DEFAULT));
});

test('a server remembers the stamp it reported, and the list keeps it through a round trip', () => {
  let list = withServer(resolveServerList(null, null, null, DEFAULT), OWN, null, DEFAULT, ' Internal.Example.NET:3210 ');
  expect(findServer(list, OWN)?.stamp).toBe('internal.example.net:3210');
  list = withStamp(list, null, 'convex.codecast.sh', DEFAULT);
  expect(list.defaultStamp).toBe('convex.codecast.sh');
  expect(resolveServerList(serializeServerList(list), null, null, DEFAULT)).toEqual(list);
  expect(stampOf(list, OWN, DEFAULT)).toBe('internal.example.net:3210');
  // One that never reported is known by the host it was typed as.
  expect(stampOf(withServer(list, OTHER, null, DEFAULT), OTHER, DEFAULT)).toBe('codecast.corp.test');
  expect(withStamp(list, OWN, 'not a host!', DEFAULT)).toBe(list);
});

test('a stamp another entry, or the build\'s own server, already goes by is never stored', () => {
  const empty = resolveServerList(null, null, null, DEFAULT);
  // Two servers both reporting the self-hosted default origin: the second keeps none.
  let list = withServer(empty, OWN, null, DEFAULT, '127.0.0.1:3210');
  list = withServer(list, OTHER, null, DEFAULT, '127.0.0.1:3210');
  expect(findServer(list, OTHER)).not.toBeNull();
  expect(findServer(list, OTHER)?.stamp).toBeUndefined();
  expect(findServer(list, OWN)?.stamp).toBe('127.0.0.1:3210');
  expect(withStamp(list, OTHER, '127.0.0.1:3210', DEFAULT)).toBe(list);
  expect(stampRefusal(list, OTHER, '127.0.0.1:3210', DEFAULT)).toContain('convex.example.com');
  // Reporting its own stamp again is no clash.
  expect(stampRefusal(list, OWN, '127.0.0.1:3210', DEFAULT)).toBeNull();
  // The build's own stamp, reported or just its host, cannot be taken by an added server.
  const own = withStamp(list, null, 'convex.codecast.sh', DEFAULT);
  expect(withStamp(own, OTHER, 'convex.codecast.sh', DEFAULT)).toBe(own);
  expect(withStamp(list, OTHER, 'convex.codecast.sh', DEFAULT)).toBe(list);
  expect(findServer(withServer(empty, OTHER, null, DEFAULT, 'Convex.CodeCast.sh'), OTHER)?.stamp).toBeUndefined();
  // Nor the host an entry that never reported is known by.
  const typed = withServer(empty, OWN, null, DEFAULT);
  expect(findServer(withStamp(withServer(typed, OTHER, null, DEFAULT), OTHER, 'convex.example.com', DEFAULT), OTHER)?.stamp).toBeUndefined();
  // The build's own server is refused a stamp an added server reported.
  expect(withStamp(list, null, '127.0.0.1:3210', DEFAULT).defaultStamp).toBeUndefined();
});

test('a stamp refused because another entry holds it is kept aside, and taken once nobody else does', () => {
  const empty = resolveServerList(null, null, null, DEFAULT);
  let list = withServer(empty, OWN, null, DEFAULT, '127.0.0.1:3210');
  list = withServer(list, OTHER, null, DEFAULT, '127.0.0.1:3210');
  expect(findServer(list, OTHER)?.refusedStamp).toBe('127.0.0.1:3210');
  expect(withStamp(list, OTHER, '127.0.0.1:3210', DEFAULT)).toBe(list);
  expect(resolveServerList(serializeServerList(list), null, null, DEFAULT)).toEqual(list);
  // The holder reporting it again changes nothing for the other one.
  expect(findServer(withStamp(list, OWN, '127.0.0.1:3210', DEFAULT), OTHER)?.refusedStamp).toBe('127.0.0.1:3210');
  // With the holder gone, the next report is kept and the refusal forgotten.
  const alone = withStamp(withoutServer(list, OWN), OTHER, '127.0.0.1:3210', DEFAULT);
  expect(findServer(alone, OTHER)).toMatchObject({ stamp: '127.0.0.1:3210' });
  expect(findServer(alone, OTHER)?.refusedStamp).toBeUndefined();
  // The build's own server refused a stamp an added server went by first keeps it aside too.
  const own = withStamp(list, null, '127.0.0.1:3210', DEFAULT);
  expect(own.defaultRefusedStamp).toBe('127.0.0.1:3210');
  expect(resolveServerList(serializeServerList(own), null, null, DEFAULT)).toEqual(own);
  const taken = withStamp(withoutServer(own, OWN), null, '127.0.0.1:3210', DEFAULT);
  expect(taken).toMatchObject({ defaultStamp: '127.0.0.1:3210' });
  expect(taken.defaultRefusedStamp).toBeUndefined();
  // An added server claiming the build's own identity is refused and nothing is kept aside.
  const claimed = withStamp(withStamp(list, null, 'convex.codecast.sh', DEFAULT), OTHER, 'convex.codecast.sh', DEFAULT);
  expect(findServer(claimed, OTHER)?.refusedStamp).toBe('127.0.0.1:3210');
  expect(findServer(withServer(empty, OTHER, null, DEFAULT, 'convex.codecast.sh'), OTHER)?.refusedStamp).toBeUndefined();
});
