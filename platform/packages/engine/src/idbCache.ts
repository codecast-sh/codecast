import Dexie from "dexie";
import type { Patch } from "mutative";
import { createCoalescedWriter, diffCollection, diffPatchedRows, patchedIds } from "./idbCollectionDiff";
import { deriveRegistryMaps, type RegistryMaps } from "./registry";
import { SHARD_KEYS, SHARD_PENDING_KEY, diffRows, hasRow, emptySharded, isSharded, lockOf, lockRowId, shardify, type Sharded } from "./shards";
import type { OutboxEnqueueOptions, OutboxEntry, PlatformConfig } from "./types";
import { pendingForStructuredClone } from "./syncProtocol";
import { OUTBOX_STAMP_KEY, OUTBOX_STAMP_STORE, stampOutboxRow } from "./stampClock";
import {
  DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS,
  adoptShardPending,
  defaultIsServerId,
  diskDeleteAllowed,
  expireExcludeTombstones,
  overlayHeldLocks,
  type DetailRecord,
  type IdbCache,
} from "./cacheContract";

export {
  PERSISTENCE_AVAILABLE,
  DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS,
  adoptShardPending,
  expireExcludeTombstones,
  overlayHeldLocks,
  type DetailRecord,
  type PlatformCache,
  type IdbCache,
} from "./cacheContract";

// Default retention for the detail tables. Every detail row ever written stays
// on disk unless something prunes it, and detail payloads are the large ones
// (message bodies with inline images), so an unbounded store climbs into the
// hundreds of MB.
const DEFAULT_DETAIL_MAX_ROWS = 300;
const DEFAULT_DETAIL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DETAIL_WRITE_DEBOUNCE_MS = 300;
const DETAIL_PRUNE_THROTTLE_MS = 5 * 60 * 1000; // at most once per 5 min
const DETAIL_PROTECT_RECENT_MS = 10 * 60 * 1000; // never prune a row touched this recently

export function createIdbCache(
  config: PlatformConfig,
  maps: RegistryMaps = deriveRegistryMaps(config.registry),
): IdbCache {
  const detailTables = config.detailTables ?? {};
  const tombstoneTtl = config.excludeTombstoneTtlMs ?? DEFAULT_EXCLUDE_TOMBSTONE_TTL_MS;
  const isServerId = config.isServerId ?? defaultIsServerId;
  const hooks = config.cache ?? {};
  const deleteAllowed = hooks.deleteAllowed
    ?? ((key: string, id: string, pending: Record<string, { type?: string } | undefined>) =>
      diskDeleteAllowed(id, pending[`${key}:${id}`]?.type === "exclude", isServerId));
  const canWrite = hooks.canWrite ?? (() => true);

  // Schema derived from the registry: one table per persisted collection, the
  // shared meta blob table, one table per detail table, and the dispatch outbox.
  // The outbox has no `ts` index on purpose. Every send puts a row and deletes
  // it on acknowledgement, and Chromium keeps a deleted row's index entry while
  // the connection stays open, so an indexed read of the empty table steps over
  // every dead entry since boot (476 ms in a day-old codecast tab, 3 ms by
  // primary key). loadOutbox sorts the few live rows in memory.
  // Beside it, one row holding the highest stamp stored (stampOutboxRow), so
  // a new row is stamped without reading every row. A new store: an app picks
  // it up with its next dbVersion bump, and until then every enqueue scans.
  const stores: Record<string, string> = { meta: "key", dispatchOutbox: "id", [OUTBOX_STAMP_STORE]: "key" };
  for (const key of maps.collectionStoreKeys) stores[key] = maps.collectionIndexes[key] ?? "_id";
  for (const [name, detail] of Object.entries(detailTables)) {
    stores[name] = `${detail.keyField}, latestTimestamp`;
  }
  Object.assign(stores, hooks.extraTables);

  const db = new Dexie(config.dbName);
  db.version(config.dbVersion).stores(stores);
  if (hooks.onUpgradeBlocked) {
    const told = hooks.onUpgradeBlocked;
    // A schema upgrade waits for every other tab of the app to let go of the
    // database; "ready" (sticky: a reopen after a versionchange close too)
    // means it went through.
    db.on("blocked", () => told(true));
    db.on("ready", () => { told(false); }, true);
  }

  const collectionTables: Record<string, Dexie.Table<any, string>> = Object.fromEntries(
    maps.collectionStoreKeys.map((key) => [key, (db as any)[key] as Dexie.Table<any, string>]),
  );
  const metaTable = (db as any).meta as Dexie.Table<{ key: string; value: any }, string>;
  const outboxTable = (db as any).dispatchOutbox as Dexie.Table<OutboxEntry, string>;
  // Whether the open database has the stamp store: one opened at an older
  // dbVersion lacks it until the app bumps the version, and a transaction
  // naming a store the database lacks fails, so such a page keeps the scan.
  const hasStampStore = (): boolean => {
    try {
      return db.isOpen() && db.backendDB().objectStoreNames.contains(OUTBOX_STAMP_STORE);
    } catch {
      return false;
    }
  };
  const metaKeys = new Set<string>(maps.metaStoreKeys);

  let hydrating = false;

  const META_WRITE_DEBOUNCE_MS = 250;
  // A value of undefined deletes the row (an emptied lock bucket).
  const metaWriter = createCoalescedWriter(
    (key, value) => {
      if (value === undefined) metaTable.delete(key).catch(() => {});
      else metaTable.put({ key, value }).catch(() => {});
    },
    META_WRITE_DEBOUNCE_MS,
  );

  // What each collection table currently holds on disk, by id → row reference.
  // Lets writePatchesToIDB persist only the rows that actually changed (and
  // delete the ones that disappeared) instead of clearing + re-pouring the whole
  // table. Seeded from loadCache so the first post-hydrate write diffs against
  // disk, not an empty set (which would leave pruned rows stranded as ghosts).
  const lastPersisted = new Map<string, Map<string, any>>();

  // Large keys (shards.ts): the shadow is the container last written, and a
  // write diffs containers by bucket identity instead of every row.
  const isLarge = (key: string) => maps.isLarge?.(key) ?? false;
  const lastPersistedSharded = new Map<string, Sharded>();
  // shardPending as last written, per store: one meta row per (store, shard, bucket).
  let lastShardPending: Record<string, Sharded> = {};
  const shardPendingRowKey = (store: string, shard: string, bucket: string) => `${SHARD_PENDING_KEY}:${store}:${shard}:${bucket}`;

  function writeShardedCollection(key: string, table: Dexie.Table<any, string>, state: any, patches: Patch[]): void {
    const data = state[key];
    if (!isSharded(data)) return;
    const prev = lastPersistedSharded.get(key) ?? emptySharded();
    const puts: any[] = [];
    const deletes = new Set<string>();
    const isExcluded = (id: string) => lockOf(state, key, id, `${key}:${id}`)?.type === "exclude";
    diffRows(prev, data, (id, _before, after) => {
      if (after !== undefined) puts.push(after);
      else if (isExcluded(id) || deleteAllowed(key, id, (state.pending ?? {}) as any)) deletes.add(id);
    });
    // An exclude planted for a row memory no longer held still removes it from disk.
    for (const patch of patches) {
      const path = patch.path as (string | number)[];
      if (path[0] === SHARD_PENDING_KEY && path[1] === key && path.length >= 5) {
        const lockKey = String(path[4]);
        const { id } = lockRowId(lockKey, patch.value as any);
        if (lockKey === `${key}:${id}` && isExcluded(id) && !hasRow(data, id)) deletes.add(id);
      }
    }
    lastPersistedSharded.set(key, data);
    if (puts.length || deletes.size) {
      db.transaction("rw", table, async () => {
        if (deletes.size) await table.bulkDelete([...deletes]);
        if (puts.length) await table.bulkPut(puts);
      }).catch(() => {});
    }
  }

  function writeShardPending(state: any): void {
    const next = (state[SHARD_PENDING_KEY] ?? {}) as Record<string, Sharded>;
    if (next === lastShardPending) return;
    const puts: Array<{ key: string; value: any }> = [];
    const deletes: string[] = [];
    for (const store of new Set([...Object.keys(lastShardPending), ...Object.keys(next)])) {
      const before = lastShardPending[store];
      const after = next[store];
      if (before === after) continue;
      for (const s of SHARD_KEYS) {
        const bs = before?.[s];
        const as = after?.[s];
        if (bs === as) continue;
        for (const b of new Set([...Object.keys(bs ?? {}), ...Object.keys(as ?? {})])) {
          const leaf = as?.[b];
          if (bs?.[b] === leaf) continue;
          const rowKey = shardPendingRowKey(store, s, b);
          if (leaf && Object.keys(leaf).length > 0) puts.push({ key: rowKey, value: pendingForStructuredClone(leaf) });
          else deletes.push(rowKey);
        }
      }
    }
    lastShardPending = next;
    // At once, like the flat pending map: a lock must be on disk no later
    // than the outbox row whose write it protects.
    if (puts.length) metaTable.bulkPut(puts).catch(() => {});
    if (deletes.length) metaTable.bulkDelete(deletes).catch(() => {});
  }

  function writePatchesToIDB(patches: Patch[], state: any): void {
    if (hydrating) return;

    const affectedKeys = new Set<string>();
    for (const patch of patches) {
      const path = patch.path as (string | number)[];
      if (path.length > 0) affectedKeys.add(String(path[0]));
    }

    if (!canWrite()) return;
    if (affectedKeys.has(SHARD_PENDING_KEY) || (affectedKeys.has("pending") && maps.largeKeys?.length)) writeShardPending(state);

    for (const key of affectedKeys) {
      const table = collectionTables[key];
      if (table && isLarge(key)) {
        writeShardedCollection(key, table, state, patches);
      } else if (table) {
        const data = state[key];
        if (data && typeof data === "object") {
          const prevShadow = lastPersisted.get(key);
          // NEVER wipe the cache from a store-shrink. A row leaves IDB ONLY when
          // it was explicitly removed — a delete plants a `${key}:${id}` exclude
          // in `pending`. A diff-delete with NO exclude means the in-memory store
          // is merely MISSING the row (a paused hydration, a windowed live
          // payload, a bug), so keep it on disk AND in the shadow. Read-time
          // filters hide stale rows; the durable cache is never destroyed. This
          // makes a whole-collection wipe structurally impossible — only
          // intentional per-row removals delete.
          const pending = (state.pending || {}) as Record<string, { type?: string }>;
          const isRemoved = (id: string) => deleteAllowed(key, id, pending as any);
          let puts: any[];
          let deletes: string[];
          // The patches name the rows this write touched: only those are compared, so a
          // write of a few rows into a large collection costs the rows, not the collection.
          // A collection the app says needs it (removals only a full diff finds) takes the full diff.
          const ids = prevShadow && !hooks.needsFullDiff?.(key) ? patchedIds(patches, key) : null;
          if (prevShadow && ids) {
            ({ puts, deletes } = diffPatchedRows(prevShadow, data, ids, isRemoved));
          } else {
            const diff = diffCollection(prevShadow, data);
            const next = diff.next;
            puts = diff.puts;
            deletes = [];
            for (const id of diff.deletes) {
              if (isRemoved(id)) deletes.push(id);
              else if (prevShadow?.has(id)) next.set(id, prevShadow.get(id));
            }
            lastPersisted.set(key, next);
            hooks.fullDiffWritten?.(key);
          }
          if (puts.length || deletes.length) {
            // One transaction so a row is never momentarily absent: removed rows
            // and changed rows commit together, and unchanged rows are never
            // touched. Replaces a clear()+bulkPut full-table rewrite.
            db.transaction("rw", table, async () => {
              if (deletes.length) await table.bulkDelete(deletes);
              if (puts.length) await table.bulkPut(puts);
            }).catch(() => {});
          }
        }
      } else if (metaKeys.has(key)) {
        // A meta value is one blob, written once per quiet spell with its latest value (page hide flushes
        // it). The pending map is the exception: its locks protect writes the outbox has on disk at once,
        // so a page that dies in the quiet spell would leave parked writes unprotected after a reload.
        if (key === "pending") metaTable.put({ key, value: pendingForStructuredClone(state[key]) }).catch(() => {});
        else metaWriter.write(key, state[key]);
      }
    }
  }

  /**
   * The cached state, or null when there is none. `keys` loads only those
   * keys (a first-paint pass, then the rest); `context` is what the caller
   * already holds (the signed-in user, say), passed to the app's retention.
   */
  async function loadCache(keys?: readonly string[], context: Record<string, any> = {}): Promise<Record<string, any> | null> {
    try {
      const wanted = keys ? new Set(keys) : null;
      const result: Record<string, any> = {};
      let hasData = false;

      const collectionEntries = Object.entries(collectionTables).filter(([key]) => !wanted || wanted.has(key));
      const wantedMeta = [...metaKeys].filter((key) => !wanted || wanted.has(key));
      const wantsLocks = !wanted || wanted.has("pending");
      const [collectionResults, metaRows, lockRows] = await Promise.all([
        Promise.all(collectionEntries.map(([, table]) => table.toArray())),
        metaTable.bulkGet(wantedMeta),
        wantsLocks ? metaTable.where("key").startsWith(`${SHARD_PENDING_KEY}:`).toArray() : Promise.resolve([]),
      ]);

      // The meta blobs first: retention and row hydrators read them (the
      // lock map, the app's pointers), with the caller's context under them.
      const meta: Record<string, any> = { ...context };
      for (const row of metaRows) if (row) meta[row.key] = row.value;
      const now = Date.now();
      const hydrateCtx = { pending: (meta.pending as Record<string, any> | undefined) ?? {} };

      collectionEntries.forEach(([key, table], i) => {
        let rows = collectionResults[i]!;
        const shadow = new Map<string, any>();
        const validRow = maps.collectionRowValidator(key);
        const hydrateRow = maps.collectionRowHydrator(key);
        const invalid: string[] = [];
        const trimmed: any[] = [];
        if (rows.length > 0 && hooks.retain) {
          const kept = hooks.retain(key, rows, meta, now);
          if (kept) {
            rows = kept.keep;
            if (kept.drop.length) table.bulkDelete(kept.drop).catch(() => {});
          }
        }
        if (rows.length > 0) {
          const map: Record<string, any> = {};
          for (const row of rows) {
            if (validRow && !validRow(row)) { invalid.push(row._id); continue; }
            const kept = hydrateRow ? hydrateRow(row, hydrateCtx) : row;
            if (kept !== row) trimmed.push(kept);
            map[row._id] = kept; shadow.set(row._id, kept);
          }
          if (Object.keys(map).length > 0) {
            result[key] = isLarge(key) ? shardify(map) : map;
            hasData = true;
          }
        }
        // Rows of another collection are removed from disk, and trimmed rows
        // are written back so disk shrinks with memory.
        if (invalid.length) table.bulkDelete(invalid).catch(() => {});
        if (trimmed.length) table.bulkPut(trimmed).catch(() => {});
        if (isLarge(key)) lastPersistedSharded.set(key, result[key] ?? emptySharded());
        else lastPersisted.set(key, shadow);
      });

      const shardPending: Record<string, Sharded> = {};
      for (const row of lockRows) {
        const parts = row.key.slice(SHARD_PENDING_KEY.length + 1).split(":");
        const bucket = parts.pop()!;
        const shard = parts.pop()!;
        const store = parts.join(":");
        if (!SHARD_KEYS.includes(shard)) continue;
        (shardPending[store] ??= emptySharded())[shard]![bucket] = row.value;
      }
      for (const row of metaRows) {
        if (!row) continue;
        result[row.key] = row.value;
        hasData = true;
      }

      if (result.pending && typeof result.pending === "object") {
        result.pending = expireExcludeTombstones(result.pending, Date.now(), tombstoneTtl, maps.isUnprotectedField);
      }
      // Locks are adopted into their homes only by a load that read the lock
      // map: a partial load without it would see every flat lock as absent.
      if ((!wanted || wanted.has("pending")) && (maps.largeKeys?.length || Object.keys(shardPending).length)) {
        const moved = adoptShardPending(result, shardPending, maps, tombstoneTtl);
        const adopted = (result[SHARD_PENDING_KEY] ?? {}) as Record<string, Sharded>;
        // Bring the lock rows on disk to what was adopted: buckets whose
        // tombstones expired, buckets of a key no longer large, and buckets
        // that took flat locks in. Untouched buckets are not rewritten.
        const puts: Array<{ key: string; value: any }> = [];
        const deletes: string[] = [];
        for (const [store, c] of Object.entries(shardPending)) {
          for (const sk of SHARD_KEYS) {
            for (const [b, raw] of Object.entries(c[sk] ?? {})) {
              const now = adopted[store]?.[sk]?.[b];
              if (!now || Object.keys(now).length === 0) deletes.push(shardPendingRowKey(store, sk, b));
              else if (!sameLeaf(raw as Record<string, any>, now)) puts.push({ key: shardPendingRowKey(store, sk, b), value: now });
            }
          }
        }
        for (const [store, c] of Object.entries(adopted)) {
          for (const sk of SHARD_KEYS) {
            for (const [b, leaf] of Object.entries(c[sk] ?? {})) {
              if (shardPending[store]?.[sk]?.[b] === undefined && Object.keys(leaf).length > 0) {
                puts.push({ key: shardPendingRowKey(store, sk, b), value: leaf });
              }
            }
          }
        }
        if (puts.length) metaTable.bulkPut(puts).catch(() => {});
        if (deletes.length) metaTable.bulkDelete(deletes).catch(() => {});
        lastShardPending = adopted;
        if (Object.keys(adopted).length > 0) hasData = true;
        if (moved) {
          // Locks moved between homes: the flat blob is rewritten too, or a
          // reload would move its stale copy again.
          metaTable.put({ key: "pending", value: pendingForStructuredClone(result.pending ?? {}) }).catch(() => {});
          hasData = true;
        }
      }

      hooks.afterLoad?.(result, meta, now);
      overlayHeldLocks(result);
      return hasData ? result : null;
    } catch {
      return null;
    }
  }

  function setHydrating(v: boolean): void {
    hydrating = v;
  }

  // -- Detail tables --

  // IDB writes are coalesced per key. A detail write fires on nearly every live
  // tick for the open record, and each write serializes the ENTIRE payload — a
  // single put can be multiple MB. Writing the whole thing on every tick is pure
  // waste: this row is a reload cache, not the live source of truth (the
  // in-memory store is, and it still updates synchronously). We keep only the
  // latest payload per key and flush on a short trailing timer, collapsing a
  // burst of N ticks into one write. The timer is scheduled once per burst (not
  // reset on each write), so a continuous stream still flushes at most every
  // DEBOUNCE_MS rather than starving. Reads consult the pending buffer first for
  // read-your-writes, and page-hide flushes so an abrupt close still persists
  // the freshest state.
  const pendingDetailWrites = new Map<string, Map<string, any>>();
  let detailWriteTimer: ReturnType<typeof setTimeout> | null = null;
  // Wall-clock of the last write per key — a record open on screen is written
  // continuously, so a recent touch marks it protected from pruning even if its
  // own freshness stamp is old.
  const detailTouchedAt = new Map<string, Map<string, number>>();
  const detailLastPruneAt = new Map<string, number>();

  const detailStamp = (table: string, value: any): number => {
    const derive = detailTables[table]?.latestTimestamp;
    if (!derive) return Date.now();
    try {
      return derive(value) || Date.now();
    } catch {
      return Date.now();
    }
  };

  function flushDetail(): void {
    if (detailWriteTimer) {
      clearTimeout(detailWriteTimer);
      detailWriteTimer = null;
    }
    if (pendingDetailWrites.size === 0) return;
    const batch = Array.from(pendingDetailWrites.entries());
    pendingDetailWrites.clear();
    for (const [tableName, byKey] of batch) {
      const detail = detailTables[tableName];
      const table = (db as any)[tableName] as Dexie.Table<any, string> | undefined;
      if (!detail || !table) continue;
      for (const [key, value] of byKey) {
        table
          .put({ [detail.keyField]: key, value, latestTimestamp: detailStamp(tableName, value) })
          .catch(() => {});
      }
      maybePruneDetail(tableName);
    }
  }

  // Drop detail rows beyond the cap (oldest by latestTimestamp) and past the
  // TTL, skipping any key currently buffered or recently touched. Reads only
  // primary keys off the latestTimestamp index, so the large payloads are never
  // loaded; best-effort and never throws.
  async function pruneDetail(tableName: string): Promise<void> {
    try {
      const detail = detailTables[tableName];
      const table = (db as any)[tableName] as Dexie.Table<any, string> | undefined;
      if (!detail || !table) return;
      const now = Date.now();
      const maxRows = detail.maxRows ?? DEFAULT_DETAIL_MAX_ROWS;
      const ttlMs = detail.ttlMs ?? DEFAULT_DETAIL_TTL_MS;

      const protectedKeys = new Set<string>(pendingDetailWrites.get(tableName)?.keys() ?? []);
      const touched = detailTouchedAt.get(tableName);
      if (touched) {
        for (const [key, ts] of touched) {
          if (now - ts <= DETAIL_PROTECT_RECENT_MS) protectedKeys.add(key);
          else touched.delete(key); // let the recency map self-bound
        }
      }

      // Ascending by latestTimestamp (oldest first); everything past the cap is
      // the least-recently-active tail. primaryKeys() reads the index only.
      const orderedKeys = await table.orderBy("latestTimestamp").primaryKeys();
      const overCap =
        orderedKeys.length > maxRows ? orderedKeys.slice(0, orderedKeys.length - maxRows) : [];
      const expired = await table
        .where("latestTimestamp")
        .below(now - ttlMs)
        .primaryKeys();

      const doomed = new Set<string>([...(overCap as string[]), ...(expired as string[])]);
      for (const key of protectedKeys) doomed.delete(key);
      if (doomed.size > 0) await table.bulkDelete([...doomed]);
    } catch {
      // Maintenance is best-effort — the durable cache tolerates skipped prunes.
    }
  }

  function maybePruneDetail(tableName: string): void {
    const now = Date.now();
    if (now - (detailLastPruneAt.get(tableName) ?? 0) < DETAIL_PRUNE_THROTTLE_MS) return;
    detailLastPruneAt.set(tableName, now);
    void pruneDetail(tableName);
  }

  async function loadDetail(tableName: string, key: string): Promise<DetailRecord | null> {
    // Read-your-writes: a just-written-but-not-yet-flushed payload is the
    // freshest truth, so serve it before falling back to the persisted row.
    const buffered = pendingDetailWrites.get(tableName)?.get(key);
    if (buffered !== undefined) {
      return { value: buffered, latestTimestamp: detailStamp(tableName, buffered) };
    }
    try {
      const detail = detailTables[tableName];
      const table = (db as any)[tableName] as Dexie.Table<any, string> | undefined;
      if (!detail || !table) return null;
      const row = await table.get(key);
      if (!row) return null;
      return { value: row.value, latestTimestamp: row.latestTimestamp };
    } catch {
      return null;
    }
  }

  function writeDetail(tableName: string, key: string, value: any): void {
    if (hydrating || !canWrite()) return;
    if (!detailTables[tableName]) return;
    let touched = detailTouchedAt.get(tableName);
    if (!touched) detailTouchedAt.set(tableName, (touched = new Map()));
    touched.set(key, Date.now());
    let byKey = pendingDetailWrites.get(tableName);
    if (!byKey) pendingDetailWrites.set(tableName, (byKey = new Map()));
    byKey.set(key, value);
    if (!detailWriteTimer) detailWriteTimer = setTimeout(flushDetail, DETAIL_WRITE_DEBOUNCE_MS);
  }

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", () => { flushDetail(); metaWriter.flush(); });
    window.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") { flushDetail(); metaWriter.flush(); }
    });
  }

  // -- Dispatch outbox: persist server-bound mutations until acknowledged --

  // Return the real promises: the middleware's storage watchdog and outbox
  // retirement need to observe commit/failure. Swallowing errors here would
  // report a wedged IndexedDB as healthy.
  // A row new to the outbox is stamped inside this transaction, past every
  // row already there (mintOutboxStamp, F39); a row put again keeps its stamp,
  // on disk or, after a failed put, off it (keptOutboxStamp).
  function enqueueDispatch(entry: OutboxEntry, opts?: OutboxEnqueueOptions): Promise<void | number> {
    if (!canWrite()) return Promise.resolve();
    const stored = hooks.storableOutbox ? hooks.storableOutbox(entry) : entry;
    if (!stored) return Promise.resolve();
    const stampTable = hasStampStore() ? db.table(OUTBOX_STAMP_STORE) : null;
    return db.transaction("rw", stampTable ? [outboxTable, stampTable] : [outboxTable], async () => {
      if (await outboxTable.get(stored.id)) {
        await outboxTable.put(stored);
        return stored.ts;
      }
      const ts = await stampOutboxRow({
        stamps: async () => { const stamps: number[] = []; await outboxTable.each((row) => { stamps.push(row.ts); }); return stamps; },
        high: stampTable ? {
          read: async () => (await stampTable.get(OUTBOX_STAMP_KEY))?.ts,
          write: async (high) => { await stampTable.put({ key: OUTBOX_STAMP_KEY, ts: high }); },
        } : null,
      }, stored.ts, !!opts?.keepStamp);
      await outboxTable.put(ts === stored.ts ? stored : { ...stored, ts });
      return ts;
    });
  }

  function removeDispatch(id: string): Promise<void> {
    return outboxTable.delete(id);
  }

  function updateDispatch(id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined): Promise<void> {
    if (!canWrite()) return Promise.resolve();
    return db.transaction("rw", outboxTable, async () => {
      const current = await outboxTable.get(id);
      if (!current) return;
      const next = edit(current);
      if (!next) return;
      const stored = hooks.storableOutbox ? hooks.storableOutbox(next) : next;
      if (stored) await outboxTable.put(stored);
    });
  }

  async function loadOutbox(): Promise<OutboxEntry[]> {
    try {
      return (await outboxTable.toArray()).sort((a, b) => a.ts - b.ts);
    } catch {
      return [];
    }
  }

  // Sign-out purge: drop every locally persisted row (collections, detail rows,
  // meta, parked outbox). The caller owns navigation/reload afterwards.
  /**
   * Delete everything on disk, then reopen empty. `keepMeta` names meta rows
   * that survive (an account's own unsent input, say): they are read first and
   * written back into the fresh database.
   */
  async function purgeLocalCache(opts?: { keepMeta?: (key: string) => boolean }): Promise<void> {
    pendingDetailWrites.clear();
    metaWriter.drop();
    lastPersisted.clear();
    lastPersistedSharded.clear();
    lastShardPending = {};
    let kept: Array<{ key: string; value: any }> = [];
    if (opts?.keepMeta) {
      try { kept = (await metaTable.toArray()).filter((row) => opts.keepMeta!(row.key)); } catch { kept = []; }
    }
    try {
      await db.delete();
    } finally {
      await db.open().catch(() => {});
    }
    if (kept.length) await metaTable.bulkPut(kept);
  }

  return {
    db,
    writePatchesToIDB,
    loadCache,
    setHydrating,
    loadDetail,
    writeDetail,
    flushDetail,
    /** Write the coalesced meta rows (the pending map, lock buckets) now. */
    flushMeta: () => metaWriter.flush(),
    enqueueDispatch,
    removeDispatch,
    loadOutbox,
    updateDispatch,
    purgeLocalCache,
    _resetPersistedShadow: () => {
      lastPersisted.clear();
      lastPersistedSharded.clear();
      lastShardPending = {};
    },
  };
}


// Two lock buckets hold the same entries (an entry restamped at load counts as changed).
function sameLeaf(a: Record<string, any>, b: Record<string, any>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (a[k] !== b[k] && JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  return true;
}
