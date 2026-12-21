// A legacy custom server whose address collides with the build's own server's
// auth keys is moved to an isolated namespace and starts signed out. Whatever it
// signed in with is still under the shared keys, so those are cleared once, when
// the entry is first resolved, and the build's own server starts signed out too.
import { expect, test } from 'bun:test';
import { authStorageKeyFor, collidesWithDefault, isStoredServerList, resolveServerList, serializeServerList } from './serverList';
import { defaultAuthItems, dropCollidingLegacyAuth } from './serverSessions';

const DEFAULT = 'https://convex.codecast.sh';
const COLLIDING = 'https://convex-codecast.sh';
const CUSTOM = 'https://convex.example.com';

function keychain(...keys: string[]) {
  const items = new Map(keys.map((k) => [k, 'x']));
  return { items, remove: async (key: string) => void items.delete(key) };
}

test('the items that hold the build\'s own tokens are the JWT and refresh token, both generations', () => {
  const jwt = authStorageKeyFor(DEFAULT, '__convexAuthJWT');
  const refresh = authStorageKeyFor(DEFAULT, '__convexAuthRefreshToken');
  expect(defaultAuthItems(DEFAULT).sort()).toEqual([jwt, `${jwt}_afu`, refresh, `${refresh}_afu`].sort());
});

test('a colliding legacy server first resolved clears the shared keys, so codecast.sh starts signed out', async () => {
  const list = resolveServerList(null, COLLIDING, null, DEFAULT);
  expect(collidesWithDefault(list, DEFAULT)).toBe(true);
  const other = authStorageKeyFor('https://elsewhere.test', '__convexAuthJWT');
  const kc = keychain(...defaultAuthItems(DEFAULT), other);
  expect(await dropCollidingLegacyAuth(list, isStoredServerList(null, DEFAULT), DEFAULT, kc.remove)).toBe(true);
  // Only the shared keys go: another server's tokens stay.
  expect([...kc.items.keys()]).toEqual([other]);
});

test('once the list is stored the keys are never cleared again: codecast.sh owns them then', async () => {
  const list = resolveServerList(null, COLLIDING, null, DEFAULT);
  const raw = serializeServerList(list);
  const kc = keychain(...defaultAuthItems(DEFAULT));
  expect(await dropCollidingLegacyAuth(resolveServerList(raw, COLLIDING, null, DEFAULT), isStoredServerList(raw, DEFAULT), DEFAULT, kc.remove)).toBe(false);
  expect(kc.items.size).toBe(4);
});

test('a legacy server that does not collide clears nothing', async () => {
  const list = resolveServerList(null, CUSTOM, null, DEFAULT);
  const kc = keychain(...defaultAuthItems(DEFAULT));
  expect(collidesWithDefault(list, DEFAULT)).toBe(false);
  expect(await dropCollidingLegacyAuth(list, false, DEFAULT, kc.remove)).toBe(false);
  expect(await dropCollidingLegacyAuth(resolveServerList(null, null, null, DEFAULT), false, DEFAULT, kc.remove)).toBe(false);
  expect(kc.items.size).toBe(4);
});

test('a delete that fails leaves the list unwritten for the next launch to retry', async () => {
  const list = resolveServerList(null, COLLIDING, null, DEFAULT);
  await expect(dropCollidingLegacyAuth(list, false, DEFAULT, async () => { throw new Error('locked'); })).rejects.toThrow('locked');
});
