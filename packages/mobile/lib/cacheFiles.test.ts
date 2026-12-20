import { expect, test } from 'bun:test';
import { deleteCacheFiles } from './cacheFiles';

// expo-sqlite's kv-store, as much of it as the cache uses: one flat table per file.
function fakeKv() {
  const files = new Map<string, Map<string, string>>();
  const open = (name: string) => {
    if (!files.has(name)) files.set(name, new Map());
    const rows = files.get(name)!;
    return {
      name,
      getAllKeys: async () => [...rows.keys()],
      removeItem: async (key: string) => void rows.delete(key),
      clear: async () => void rows.clear(),
    };
  };
  class SQLiteStorage {
    constructor(name: string) {
      return open(name) as unknown as SQLiteStorage;
    }
  }
  const original = open('original');
  return { files, kv: { default: original, SQLiteStorage }, seed: (name: string, keys: string[]) => keys.forEach((k) => open(name) && files.get(name)!.set(k, 'x')) };
}

test('removing a server empties its cache and pending-input files and touches no other file', async () => {
  const { files, kv, seed } = fakeKv();
  seed('codecast-store-serverone', ['col:tasks', 'meta:x']);
  seed('codecast-pending-input-serverone', ['pendingInput:v1:u1:a']);
  seed('codecast-store-servertwo', ['col:tasks']);
  seed('original', ['col:tasks', 'notifCatchUp:convex.codecast.sh:u1']);
  await deleteCacheFiles('serverone', () => kv);
  expect([...files.get('codecast-store-serverone')!.keys()]).toEqual([]);
  expect([...files.get('codecast-pending-input-serverone')!.keys()]).toEqual([]);
  expect([...files.get('codecast-store-servertwo')!.keys()]).toEqual(['col:tasks']);
  expect([...files.get('original')!.keys()]).toEqual(['col:tasks', 'notifCatchUp:convex.codecast.sh:u1']);
});

test('the legacy ns empties the rows the cache wrote and keeps what else shares its file', async () => {
  const { files, kv, seed } = fakeKv();
  seed('original', ['col:tasks', 'convmsg:c1', 'dispatchOutbox', 'notifCatchUp:convex.codecast.sh:u1']);
  seed('codecast-pending-input', ['pendingInput:v1:u1:a']);
  await deleteCacheFiles('', () => kv);
  expect([...files.get('original')!.keys()]).toEqual(['notifCatchUp:convex.codecast.sh:u1']);
  expect([...files.get('codecast-pending-input')!.keys()]).toEqual([]);
});

test('a binary that cannot open a file, or a file that fails, leaves the rest undone without throwing', async () => {
  const { kv } = fakeKv();
  await deleteCacheFiles('serverone', () => ({ default: kv.default }));
  await deleteCacheFiles('serverone', () => { throw new Error('no native module'); });
  const failing = { default: kv.default, SQLiteStorage: class { clear() { return Promise.reject(new Error('disk')); } } };
  await deleteCacheFiles('serverone', () => failing as never);
});
