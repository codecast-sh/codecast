// Deletes the cache of a server that is not the one this run is on, with no
// React Native in it so bun can test it. Sign-out purges the active server's
// files through the store (purgeLocalCache), which holds them open; a server
// taken off the list has none open, so its files are opened by name the way the
// store picks them (pickCacheStorage) and emptied the way a purge decides what
// is the cache's (isPurgeable). Best effort: a file that cannot be emptied is
// disk left behind, never a reason to keep the server on the list.

import { pickCacheStorage } from '@codecast/web/store/cacheNamespace';
import { isPurgeable } from '@codecast/web/store/idbCacheKeys.native';
import { optionalNative } from './optionalNative';

type Kv = Parameters<typeof pickCacheStorage>[0];
type Store = {
  getAllKeys?: () => Promise<string[]>;
  removeItem?: (key: string) => Promise<void>;
  clear?: () => Promise<void>;
  close?: () => Promise<void>;
};

// A binary without the module has no cache files to empty (the store ran in
// memory on it), so there is nothing to do and nothing to throw.
function loadKv(): Kv {
  const kv = optionalNative('ExpoSQLite', () => require('expo-sqlite/kv-store') as Kv);
  if (!kv) throw new Error('no expo-sqlite in this binary');
  return kv;
}

/** Empties the cache and pending-input files of namespace `ns`. The legacy ns
 *  ("") keeps its cache in the file every install had, which the notification
 *  catch-up watermarks share, so only the rows the cache wrote go from it; any
 *  other ns has files of its own, which are emptied whole. */
export async function deleteCacheFiles(ns: string, kv: () => Kv = loadKv): Promise<void> {
  let stores: Store[];
  let shared: unknown;
  try {
    const mod = kv();
    shared = mod.default;
    const { storage, pending } = pickCacheStorage(mod, ns);
    stores = [...new Set([storage, pending].filter(Boolean))] as Store[];
  } catch {
    return;
  }
  for (const store of stores) {
    try {
      if (ns) {
        await store.clear?.();
      } else {
        for (const key of (await store.getAllKeys?.()) ?? []) {
          if (isPurgeable(key, null)) await store.removeItem?.(key);
        }
      }
    } catch {
      // This file stays; the others still go.
    }
    // Only a file opened here is closed: the default store is the app's own.
    if (store !== shared) await store.close?.().catch(() => {});
  }
}
