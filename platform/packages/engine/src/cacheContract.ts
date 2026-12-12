// The persistence contract and the pure retention rule, with no backing
// store. idbCache.ts adds the Dexie implementation for the web; idbCache.native.ts
// re-exports this file for Metro, so a phone bundle never carries Dexie.
import type Dexie from "dexie";
import type { Patch } from "mutative";
import type { OutboxEnqueueOptions, OutboxEntry } from "./types";
import type { RegistryMaps } from "./registry";
import { SHARD_KEYS, SHARD_PENDING_KEY, emptySharded, forEachLock, lockRowId, rowOf, setRow, shardPos, type Sharded } from "./shards";

export const PERSISTENCE_AVAILABLE = typeof window !== "undefined" && typeof indexedDB !== "undefined";

// Exclude tombstones never clear for delta tables (absence ≠ deletion in
// applySyncTable), so every removal adds a permanent `pending` entry — measured
// at 1,832 entries after a heavy fan-out, and each one rides every sync push and
// every persisted pending blob. A tombstone only matters while the server could
// still resend the row, so age them out at hydration. Legacy entries without a
// timestamp get stamped `now` and age out one window later. include/field
// entries are local-first writes awaiting acknowledgment: never expired.
// Server document ids in the default shape are 32-char base32. Stub/local ids
// (a fresh row before server assignment) are shorter and would crash the
// server-side applyPatches.
const DEFAULT_SERVER_ID_RE = /^[a-z0-9]{32}$/;
export const defaultIsServerId = (id: string): boolean => DEFAULT_SERVER_ID_RE.test(id);

/**
 * Whether a row that left memory may leave disk too. A server row missing from
 * memory is not gone (a windowed payload, a paused hydration), so only an
 * explicit removal (an `exclude` lock) deletes it. A stub row is different: it
 * leaves memory only when the app removed it or its server twin superseded it,
 * and a stub kept on disk comes back beside that twin at the next load.
 */
export function diskDeleteAllowed(id: string, excluded: boolean, isServerId: (id: string) => boolean): boolean {
  return excluded || !isServerId(String(id));
}

export const DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function expireExcludeTombstones(
  pending: Record<string, any>,
  now: number,
  ttlMs: number = DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS,
  isUnprotectedField?: (key: string, field: string) => boolean,
): Record<string, any> {
  const cleaned: Record<string, any> = {};
  for (const [key, entry] of Object.entries(pending)) {
    if (entry?.type === "exclude") {
      if (!entry.ts) { cleaned[key] = { ...entry, ts: now }; continue; }
      if (now - entry.ts > ttlMs) continue;
    }
    // A field the registry now declares unprotected can hold no lock — drop
    // stale entries persisted by older builds (including corrupted ones whose
    // value shape can never echo), or they would keep overriding every server
    // push forever.
    if (entry?.type === "field" && isUnprotectedField) {
      // table:id:field, where the id may itself carry colons.
      const first = key.indexOf(":");
      const last = key.lastIndexOf(":");
      if (
        first !== -1 && last > first &&
        isUnprotectedField(key.slice(0, first), key.slice(last + 1))
      ) continue;
    }
    cleaned[key] = entry;
  }
  return cleaned;
}

export type DetailRecord = { value: any; latestTimestamp: number };

/** The persistence contract, independent of the backing store. The Dexie cache
 *  implements it for the web; the KV cache implements it for native. */
export type PlatformCache = {
  writePatchesToIDB: (patches: Patch[], state: any) => void;
  /** `keys`: load only these (default all); `context`: what the caller already holds, for the app's retention. */
  loadCache: (keys?: readonly string[], context?: Record<string, any>) => Promise<Record<string, any> | null>;
  setHydrating: (v: boolean) => void;
  loadDetail: (table: string, key: string) => Promise<DetailRecord | null>;
  writeDetail: (table: string, key: string, value: any) => void;
  flushDetail: () => void;
  /** Write the coalesced meta rows (the pending map, lock buckets) now. */
  flushMeta?: () => void;
  enqueueDispatch: (entry: OutboxEntry, opts?: OutboxEnqueueOptions) => Promise<void | number>;
  removeDispatch: (id: string) => Promise<void>;
  loadOutbox: () => Promise<OutboxEntry[]>;
  /** Rewrite a parked row atomically, leaving a removed row removed (OutboxUpdateFn). */
  updateDispatch?: (id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined) => Promise<void>;
  /** Delete everything on disk and start empty; `keepMeta` names meta rows that survive. */
  purgeLocalCache: (opts?: { keepMeta?: (key: string) => boolean }) => Promise<void>;
};

export type IdbCache = PlatformCache & {
  db: Dexie;
  /** Test hook: the persisted shadow would otherwise leak across tests. */
  _resetPersistedShadow: () => void;
};


/**
 * Loaded locks into their homes: per-bucket rows of a large key into
 * result.shardPending (stale tombstones expired), any flat `pending` entry of
 * a large key (from a build before it was large) out of the flat map into its
 * bucket, and the rows of a key no longer large back into the flat map.
 * Returns whether anything moved between homes.
 */
export function adoptShardPending(
  result: Record<string, any>,
  loaded: Record<string, Sharded>,
  maps: RegistryMaps,
  tombstoneTtl: number = DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS,
): boolean {
  const out: Record<string, Sharded> = {};
  const now = Date.now();
  let moved = false;
  let flat: Record<string, any> | null = result.pending && typeof result.pending === "object" ? result.pending : null;
  let flatCopied = false;
  const writableFlat = () => {
    if (!flatCopied) {
      flat = { ...(flat ?? {}) };
      flatCopied = true;
    }
    return flat!;
  };
  for (const [store, c] of Object.entries(loaded)) {
    const large = !!maps.isLarge?.(store);
    const next = emptySharded();
    for (const s of SHARD_KEYS) {
      for (const [b, leaf] of Object.entries(c?.[s] ?? {})) {
        const kept = expireExcludeTombstones(leaf as Record<string, any>, now, tombstoneTtl, maps.isUnprotectedField);
        if (Object.keys(kept).length === 0) continue;
        if (large) next[s]![b] = kept;
        else {
          Object.assign(writableFlat(), kept);
          moved = true;
        }
      }
    }
    if (large) out[store] = next;
  }
  if (flat) {
    for (const [key, entry] of Object.entries(flat as Record<string, any>)) {
      const { store, id } = lockRowId(key, entry);
      if (!maps.isLarge?.(store)) continue;
      delete writableFlat()[key];
      const [s, b] = shardPos(id);
      const c = (out[store] ??= emptySharded());
      (c[s]![b] ??= {})[key] = entry;
      moved = true;
    }
    if (flatCopied) result.pending = flat;
  }
  if (Object.keys(out).length > 0) result[SHARD_PENDING_KEY] = out;
  return moved;
}

/**
 * A loaded row shows the value of the field lock held on it, as it does in
 * memory. The two are written to disk separately: a row the store dropped
 * (a stale answer) stays on disk with its old values while a lock on it is
 * kept (a follower's unanswered write, F26), so the row a reload brings back
 * must take the lock's value, or the next equal edit is a no-op and the
 * parked write lands over it (F31). Mutates `result` (a loadCache result
 * that read the lock map).
 */
export function overlayHeldLocks(result: Record<string, any>): void {
  const stores = new Set<string>();
  for (const key in (result.pending ?? {}) as Record<string, unknown>) stores.add(key.slice(0, key.indexOf(":")));
  for (const store in (result[SHARD_PENDING_KEY] ?? {}) as Record<string, unknown>) stores.add(store);
  for (const store of stores) {
    const coll = result[store];
    if (!coll || typeof coll !== "object" || Array.isArray(coll)) continue;
    forEachLock(result, store, (key, entry) => {
      if (entry?.type !== "field") return;
      const rest = key.slice(store.length + 1);
      const colon = rest.lastIndexOf(":");
      if (colon <= 0) return;
      const id = rest.slice(0, colon);
      const field = rest.slice(colon + 1);
      const row = rowOf(coll, id) as Record<string, any> | undefined;
      if (!row || typeof row !== "object") return;
      if (JSON.stringify(row[field]) === JSON.stringify(entry.value)) return;
      const next = { ...row };
      if (entry.value === undefined) delete next[field];
      else next[field] = entry.value;
      setRow(coll, id, next);
    });
  }
}

