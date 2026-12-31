// Dual-write storage for the auth token: localStorage (fast sync read) plus
// IndexedDB (durable backup). The implementation lives in @platform/auth/web —
// it was extracted from this file; the database name is codecast's.
//
// Added here: a token that was removed stays removed. The backup exists for a
// localStorage the browser wiped, and it is read whenever localStorage has no
// token, which is also what a sign-out looks like. The window signing out
// deletes the backup only after its synchronous listeners ran, and a sibling
// that remounts meanwhile restored the refused token, refreshed with it, was
// refused and signed out in turn, twice a second for minutes, deleting the
// local cache each time. So a removal is first recorded in localStorage, where
// every window sees it at once, and a backup it names is never handed out. A
// wiped localStorage holds no such record, and the backup still restores it.
import { createDurableAuthStorage } from "@platform/auth/web";
import { hash53 } from "@codecast/shared/contracts/inboxSplit";

const durable = createDurableAuthStorage({ dbName: "codecast-auth" });

const removedMark = (key: string) => `${key}:removed`;

function readLocal(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** Records which value is being removed, by hash: the record outlives the token and must not contain it. */
function markRemoved(key: string): void {
  const value = readLocal(key);
  if (value === null) return;
  try { localStorage.setItem(removedMark(key), hash53(value)); } catch {}
}

const isRemoved = (key: string, value: string) => readLocal(removedMark(key)) === hash53(value);

export const subscribeAuthStorageWrites = durable.subscribeWrites;

/** The value from either tier, unless it is a backup of one that was removed. */
export async function readDurableAuthValue(key: string): Promise<string | null> {
  const value = await durable.readDurableAuthValue(key);
  return value !== null && readLocal(key) === null && isRemoved(key, value) ? null : value;
}

export function purgeDurableAuthValues(keys: readonly string[]): Promise<void> {
  keys.forEach(markRemoved);
  return durable.purgeDurableAuthValues(keys);
}

export const durableAuthStorage: Storage = {
  get length() { return durable.storage.length; },
  key: (index) => durable.storage.key(index),
  clear: () => durable.storage.clear(),
  // Synchronous when localStorage has the value, otherwise a promise; the auth client awaits both.
  getItem(key: string): any {
    if (readLocal(key) !== null) return durable.storage.getItem(key);
    return readDurableAuthValue(key).then((value) => {
      // Another window may have signed in during the read: its token wins.
      const arrived = readLocal(key);
      if (arrived !== null) return arrived;
      if (value !== null) durable.storage.setItem(key, value);
      return value;
    }, () => null);
  },
  setItem(key, value) {
    durable.storage.setItem(key, value);
    if (readLocal(removedMark(key)) !== null) localStorage.removeItem(removedMark(key));
  },
  // Both tiers, the refresh token included: our patch of the auth library
  // (patches/convex-auth-refresh-keep.mjs) removes it only once the server
  // refused it or the person signed out, never while a refresh is in flight.
  removeItem(key) {
    void purgeDurableAuthValues([key]).catch(() => {});
  },
};
