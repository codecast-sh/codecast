import { expect, test } from 'bun:test';
import { buildServerRows, canForget } from './serverRows';
import { authNamespaceOf, authStorageKeyFor, resolveServerList, withServer, type ServerList } from './serverList';
import { currentAuthItemKey } from './authStorage';

const DEFAULT = 'https://convex.codecast.sh';
const A = 'https://convex.example.com';
const B = 'https://codecast.corp.test';

const keychain = new Map<string, string>();
const read = (key: string) => keychain.get(key) ?? null;
const signIn = (list: ServerList, url: string) => keychain.set(currentAuthItemKey(authStorageKeyFor(authNamespaceOf(list, url, DEFAULT), '__convexAuthRefreshToken')), 'r');

test('the list names every server, the active one, and which hold a session', () => {
  keychain.clear();
  let list = withServer({ defaultNs: '', servers: [] }, A, null, DEFAULT);
  list = withServer(list, B, null, DEFAULT);
  signIn(list, DEFAULT);
  signIn(list, A);
  const rows = buildServerRows(list, DEFAULT, A, read);
  expect(rows.map((r) => [r.host, r.active, r.signedIn])).toEqual([
    ['convex.codecast.sh', false, true],
    ['convex.example.com', true, true],
    ['codecast.corp.test', false, false],
  ]);
});

test('only a custom, inactive, signed-out server can be forgotten', () => {
  keychain.clear();
  const list = withServer(withServer({ defaultNs: '', servers: [] }, A, null, DEFAULT), B, null, DEFAULT);
  signIn(list, A);
  const rows = buildServerRows(list, DEFAULT, DEFAULT, read);
  expect(rows.map(canForget)).toEqual([false, false, true]);
});

test('signing out of one server leaves the others listed as signed in', () => {
  keychain.clear();
  const list = withServer({ defaultNs: '', servers: [] }, A, null, DEFAULT);
  signIn(list, DEFAULT);
  signIn(list, A);
  keychain.delete(currentAuthItemKey(authStorageKeyFor(authNamespaceOf(list, A, DEFAULT), '__convexAuthRefreshToken')));
  expect(buildServerRows(list, DEFAULT, A, read).map((r) => r.signedIn)).toEqual([true, false]);
});

test('a signed-in codecast.sh is not shown as a session of a legacy server that shares its keys', () => {
  keychain.clear();
  const list = resolveServerList(null, 'https://convex-codecast.sh', null, DEFAULT);
  signIn(list, DEFAULT);
  expect(buildServerRows(list, DEFAULT, 'https://convex-codecast.sh', read).map((r) => [r.host, r.signedIn])).toEqual([
    ['convex.codecast.sh', true],
    ['convex-codecast.sh', false],
  ]);
});
