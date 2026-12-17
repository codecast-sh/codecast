import { captureException } from "./pendingInputError";
import { readPendingMessageJournal, writePendingMessageJournal, type PendingJournalStorage } from "./pendingMessageJournal";
import { importLegacyQueuedMessages, queuedMessagesFromPending, applyPendingMessageWrite, pendingMessageWrites, pendingMessagesFromRecords, retireStalePendingRecords, type PendingMessages } from "./pendingMessageJournal";
// expo-sqlite's kv-store default export is an AsyncStorage-compatible, SQLite-backed
// key-value store (getItem/setItem/removeItem + multiGet). It is durable and survives
// app restart — the RN replacement for the web Dexie engine. Metro resolves this
// .native file (and its mobile-only expo-sqlite dep) for the native bundle; the web
// bundler and tsconfig never touch it.
//
// CRITICAL — acquire it through a guarded require(), NOT a static import. expo-sqlite
// resolves its native module at module-eval time (`requireNativeModule('ExpoSQLite')`
// THROWS when the installed binary doesn't contain it). An OTA update ships JS only,
// so this code can land on an app binary built BEFORE expo-sqlite was added as a
// native dependency. With a static import the throw propagates up the import chain
// (inboxStore imports this eagerly at startup) and crashes the app on every launch —
// before expo-updates can mark the update "launched", so it auto-rolls-back and the
// update never takes. A guarded require degrades to an in-memory (non-persistent)
// session on those older binaries instead of bricking them; native persistence
// resumes automatically once users get a build that includes the ExpoSQLite module.
import type { Patch } from "mutative";
import type { AuthTokenState } from "@platform/auth/web";
import { cacheOwnershipVerdict } from "./cacheOwnershipRule";
import { collectionRowValidator, collectionRowHydrator, isPersistedClientStoreKey } from "./clientSyncRegistry";
import {
  COLLECTION_TABLES, META_KEYS, COLLECTION_PREFIX, META_PREFIX, CONVMSG_PREFIX, CONVUSERMSG_PREFIX, OUTBOX_KEY,
  PENDING_INPUT_PREFIX, SPLIT_PREFIX, PER_ROW_META_KEYS, collectionBlobKey, collectionRowKey, readPlan, readPlanSql,
  collectReadKeys, isPurgeable, ownedKeysWhere,
} from "./idbCacheKeys.native";
import { readRows, readRowsSync } from "./idbCacheRead.native";
export { _setReadSliceBytes } from "./idbCacheRead.native";
import { batchStatements, createWriteBehind } from "./idbCacheWriteBehind.native";
export { readPlan, readPlanSql };
import { diffCollection, durableDeletes } from "./idbCollectionDiff";
import { partitionSessionRetention, COLLECTION_RETENTION, expireExcludeTombstones, persistedMessageTail } from "./cacheRetention";
// A loaded row shows the value of the field lock held on it (engine F31).
import { overlayHeldLocks } from "@platform/engine";

let Storage: any = null;
// Send writes the pending-input journal with setItemSync. That used to hit the
// same SQLite file as the collection cache, so a new-session send waited on
// whatever blob/row flush was in flight and froze the button for seconds.
let PendingStorage: any = null;
// True when Storage is expo-sqlite's own store, whose table a batch can write
// in one statement; the test shim and an absent module take one key at a time.
let sqliteBacked = false;
// A suite whose shim sits on a real SQLite table hands over that connection,
// so the batch write and the one-statement read run in tests as on a phone.
let testCacheDb: any = null;
try {
  const kv = require("expo-sqlite/kv-store");
  Storage = kv.default;
  sqliteBacked = Storage != null;
  PendingStorage = typeof kv.SQLiteStorage === "function"
    ? new kv.SQLiteStorage("codecast-pending-input")
    : kv.default;
} catch {
  // Tests can't reach this require with bun's mock.module (it intercepts the
  // ESM path only), so the suite injects an AsyncStorage-compatible shim via
  // this global BEFORE importing the module — that also lets the eval-time
  // PERSISTENCE_AVAILABLE const come out true. Absent the global (production
  // on an older binary), degrade to in-memory exactly as before.
  Storage = (globalThis as any).__CODECAST_TEST_KV_STORAGE__ ?? null;
  PendingStorage = Storage;
  testCacheDb = Storage?.cacheDb ?? null;
  sqliteBacked = testCacheDb != null;
}

export type OutboxEntry = {
  id: string;
  action: string;
  args: any;
  patches: any;
  result: any;
  ts: number;
};


let _hydrating = false;

// What each collection currently holds on disk, by id → row reference. Seeded
// from loadCache so the first post-hydrate write diffs against disk. Unchanged
// row refs (live queries re-pushing the same objects) produce an empty diff
// and touch SQLite zero times; a changed ref writes that one row key.
const lastPersisted = new Map<string, Map<string, any>>();

// False when the ExpoSQLite native module is absent (OTA shipped to an older
// binary). inboxStore gates its hydrate/persist wiring on this, so the app runs
// in-memory instead of crashing. Every Storage access below is also individually
// null-guarded as defense in depth.
export const PERSISTENCE_AVAILABLE = Storage != null;

// A flush's rows in one transaction, on the connection kv-store itself uses
// (the native module hands back the one it has for a name, so nothing here
// can find the database locked by the other). Throwing sends the batch down
// the per-key path: no connection, or kv-store has not made its table yet.
async function writeBatch(puts: Array<[string, string]>, removes: string[]): Promise<void> {
  const db = await openCacheDb();
  if (!db) throw new Error("cache database unavailable");
  for (const { sql, params } of batchStatements(puts, removes)) await db.runAsync(sql, params);
}

// Scheduled writes (idbCacheWriteBehind.native).
const writes = createWriteBehind(Storage, sqliteBacked ? writeBatch : null);
const { scheduleWrite, scheduleRemove, scheduledValue } = writes;
// One remove of the leftover whole-table blob per collection per process, so a
// heartbeat does not keep issuing removeItem for a key that is already gone.
const droppedLegacyBlobs = new Set<string>();

// Test hook — see idbCache.ts.
export function _resetPersistedShadow() {
  lastPersisted.clear();
  droppedLegacyBlobs.clear();
  writes.clearScheduled();
}

export function flushPersistence(): Promise<void> {
  return writes.flush();
}

// A top-level store key is durable iff it maps to a dedicated collection or is
// whitelisted as a meta blob. Keys that satisfy neither are silently dropped on
// write — the class of bug that lost pending user messages.
export function isPersistedStoreKey(key: string): boolean {
  return isPersistedClientStoreKey(key);
}

const pendingJournalStorage: PendingJournalStorage = {
  getItem: key => PendingStorage.getItemSync(key),
  setItem: (key, value) => PendingStorage.setItemSync(key, value),
  removeItem: key => PendingStorage.removeItemSync(key),
  getAllKeys: () => PendingStorage.getAllKeysSync(),
  key: index => PendingStorage.getAllKeysSync()[index] ?? null,
  get length() { return PendingStorage.getAllKeysSync().length; },
};

async function flushPendingInputJournal(): Promise<void> {
  if (!Storage || !PendingStorage) return;
  const batches = readPendingMessageJournal(pendingJournalStorage);
  for (const batch of batches) {
    for (const write of batch.writes) {
      const key = `${PENDING_INPUT_PREFIX}${batch.ownerId}:${write.id}`;
      const raw = await Storage.getItem(key);
      const value = applyPendingMessageWrite(raw ? JSON.parse(raw) : undefined, write);
      await Storage.setItem(key, JSON.stringify(value));
    }
    PendingStorage.removeItemSync(batch.key);
  }
}

// The owner rule of idbCache.ts pendingInputOwner: user row, else token principal.
export function pendingInputOwner(currentUserId?: string | null): string | null {
  return currentUserId ?? (principalSource ? readCachePrincipal().principal : null) ?? null;
}

export function persistPendingMessageChanges(before: PendingMessages, after: PendingMessages, ownerId?: string): void {
  if (before === after) return;
  const writes = pendingMessageWrites(before, after);
  const owner = writes.length ? pendingInputOwner(ownerId) : null;
  if (!owner) return;
  if (!PendingStorage?.setItemSync) throw new Error("Update Codecast before sending so your messages can be saved safely.");
  writePendingMessageJournal(pendingJournalStorage, owner, writes);
  void flushPendingInputJournal().catch(error => captureException(error, { tags: { source: "pending-input-journal" } }));
}

async function loadPendingInput(ownerId?: string): Promise<PendingMessages> {
  if (!ownerId || !Storage) return {};
  await flushPendingInputJournal();
  const prefix = `${PENDING_INPUT_PREFIX}${ownerId}:`;
  const legacy = await Storage.getItem(META_PREFIX + "pendingMessages");
  const user = await Storage.getItem(META_PREFIX + "currentUser");
  if (legacy && user && JSON.parse(user)?._id === ownerId) {
    for (const write of pendingMessageWrites({}, JSON.parse(legacy))) {
      const key = prefix + write.id;
      if (Storage.getItemSync(key) !== null) continue;
      Storage.setItemSync(key, JSON.stringify(applyPendingMessageWrite(undefined, write)));
    }
    await Storage.removeItem(META_PREFIX + "pendingMessages");
  }
  const queued = await Storage.getItem(META_PREFIX + "queuedMessages");
  if (queued && user && JSON.parse(user)?._id === ownerId) {
    for (const write of pendingMessageWrites({}, importLegacyQueuedMessages(JSON.parse(queued)))) {
      Storage.setItemSync(prefix + write.id, JSON.stringify(applyPendingMessageWrite(undefined, write)));
    }
    await Storage.removeItem(META_PREFIX + "queuedMessages");
  }
  const keys: string[] = Storage.getAllKeysSync();
  const rows = keys.filter(key => key.startsWith(prefix)).map(key => JSON.parse(Storage.getItemSync(key)));
  const { kept, retired } = retireStalePendingRecords(rows, Date.now());
  for (const row of retired) Storage.setItemSync(prefix + row.id, JSON.stringify(row));
  return pendingMessagesFromRecords(kept);
}

function dropLegacyBlob(blobKey: string) {
  if (droppedLegacyBlobs.has(blobKey)) return;
  droppedLegacyBlobs.add(blobKey);
  scheduleRemove(blobKey);
}

function persistKeyedRows(
  storeKey: string,
  data: Record<string, any>,
  pending: Record<string, { type?: string }>,
  blobKey: string,
  rowKeyFor: (id: string) => string,
) {
  const prevShadow = lastPersisted.get(storeKey);
  const { puts, deletes: rawDeletes, next } = diffCollection(prevShadow, data);
  const deletes = durableDeletes(storeKey, rawDeletes, pending, prevShadow, next);
  lastPersisted.set(storeKey, next);
  if (puts.length || deletes.length) {
    for (const row of puts) {
      if (!row || row._id == null) continue;
      const id = String(row._id);
      scheduleWrite(rowKeyFor(id), () => JSON.stringify(row));
    }
    for (const id of deletes) scheduleRemove(rowKeyFor(id));
    dropLegacyBlob(blobKey);
  }
}

export function writePatchesToIDB(patches: Patch[], state: any) {
  if (!Storage || _hydrating) return;

  const affectedKeys = new Set<string>();
  for (const patch of patches) {
    const path = patch.path as (string | number)[];
    if (path.length > 0) affectedKeys.add(String(path[0]));
  }

  const pending = (state.pending || {}) as Record<string, { type?: string }>;
  for (const key of affectedKeys) {
    if (key === "pendingMessages" || key === "queuedMessages") continue;
    if (COLLECTION_TABLES.has(key)) {
      const data = state[key];
      if (data && typeof data === "object") {
        persistKeyedRows(key, data, pending, collectionBlobKey(key), (id) => collectionRowKey(key, id));
      }
    } else if (PER_ROW_META_KEYS.has(key)) {
      const data = state[key];
      if (data && typeof data === "object") {
        persistKeyedRows(key, data, pending, META_PREFIX + key, (id) => META_PREFIX + key + ":" + id);
      }
    } else if (META_KEYS.has(key)) {
      scheduleWrite(META_PREFIX + key, () => JSON.stringify(state[key]));
    }
  }
}

// One SQL statement for a whole read instead of one per key. kv-store's
// multiGet runs getFirstAsync per key, and a boot read spans ~22,000 rows;
// every call is a native round trip, and React Native's callback registry
// (LongLivedObjectCollection) walks every outstanding call on each
// completion, so thousands in flight cost a full core for the first minute
// after launch. The table is kv-store's own ("storage": key, value), reached
// on the connection kv-store itself holds (the native module hands back the
// one it has for a name). Bulk reads, the purge's delete and every batched
// flush (writeBatch) go through it. Null when expo-sqlite is not there (tests
// inject a shim), and the callers fall back to the per-key path.
let cacheDb: Promise<any> | null | undefined;
function openCacheDb(): Promise<any> | null {
  if (cacheDb !== undefined) return cacheDb;
  if (testCacheDb) return (cacheDb = Promise.resolve(testCacheDb));
  try {
    const name = Storage?.databaseName;
    const { openDatabaseAsync } = require("expo-sqlite");
    cacheDb = typeof name === "string" && typeof openDatabaseAsync === "function"
      ? openDatabaseAsync(name).catch(() => null)
      : null;
  } catch {
    cacheDb = null;
  }
  return cacheDb ?? null;
}

let cacheDbSync: any | null | undefined;
function openCacheDbSync(): any | null {
  if (cacheDbSync !== undefined) return cacheDbSync;
  if (testCacheDb?.getAllSync) return (cacheDbSync = testCacheDb);
  try {
    const name = Storage?.databaseName;
    const { openDatabaseSync } = require("expo-sqlite");
    cacheDbSync = typeof name === "string" && typeof openDatabaseSync === "function" ? openDatabaseSync(name) : null;
  } catch {
    cacheDbSync = null;
  }
  return cacheDbSync;
}

async function storageKeys(): Promise<string[]> {
  if (typeof Storage.getAllKeysSync === "function") return Storage.getAllKeysSync();
  if (typeof Storage.getAllKeys === "function") return await Storage.getAllKeys();
  return [];
}

function materializeLoadedCache(
  byKey: Map<string, string | null>,
  wanted: Set<string> | null,
): Record<string, any> | null {
  const result: Record<string, any> = {};
  let hasData = false;
  const collectionKeys = [...COLLECTION_TABLES].filter(key => !wanted || wanted.has(key));
  const metaKeys = [...META_KEYS].filter(key => !wanted || wanted.has(key));
  // Meta lookup first — the pending map gates hydrateRow (an unsynced local
  // edit keeps its body), and the sessions retention pass below needs
  // liveInboxIdList and lastFocusedConversationId from the same snapshot.
  const readMeta = (key: string): any => {
    try {
      const raw = byKey.get(META_PREFIX + key);
      return raw == null ? undefined : JSON.parse(raw);
    } catch { return undefined; }
  };
  const metaPending = readMeta("pending") as Record<string, any> | undefined;

  // Every collection's row values in one pass over the snapshot. Scanning all
  // of it once per collection was a hundred passes over tens of thousands of
  // keys at every boot. A key's collection is the segment after the prefix
  // (collection names hold no ":"); the bare prefix + name is a legacy blob.
  const rowValues = new Map<string, string[]>();
  for (const [storageKey, raw] of byKey) {
    if (raw == null || !storageKey.startsWith(COLLECTION_PREFIX)) continue;
    const end = storageKey.indexOf(":", COLLECTION_PREFIX.length);
    if (end < 0) continue;
    const key = storageKey.slice(COLLECTION_PREFIX.length, end);
    let values = rowValues.get(key);
    if (!values) rowValues.set(key, (values = []));
    values.push(raw);
  }

  for (const key of collectionKeys) {
      const rows: any[] = [];
      const seen = new Set<string>();
      for (const raw of rowValues.get(key) ?? []) {
        try {
          const row = JSON.parse(raw);
          if (row?._id == null || seen.has(row._id)) continue;
          seen.add(row._id);
          rows.push(row);
        } catch { /* skip a corrupt row; the next put overwrites it */ }
      }
      const blobRaw = byKey.get(collectionBlobKey(key));
      let hadLegacyBlob = false;
      if (blobRaw != null) {
        hadLegacyBlob = true;
        try {
          const blobRows = JSON.parse(blobRaw) as any[];
          if (Array.isArray(blobRows)) {
            for (const row of blobRows) {
              if (row?._id == null || seen.has(row._id)) continue;
              seen.add(row._id);
              rows.push(row);
            }
          }
        } catch { /* drop a corrupt blob; per-row keys still load */ }
      }
      if (rows.length === 0 && !hadLegacyBlob) {
        lastPersisted.set(key, new Map());
        continue;
      }
      // Seed the persistence shadow with what's on disk so the first write after
      // hydrate diffs against reality (see idbCache.ts).
      const shadow = new Map<string, any>();
      const validRow = collectionRowValidator(key);
      const hydrateRow = collectionRowHydrator(key);
      const hydrateCtx = { pending: (metaPending as Record<string, any> | undefined) ?? {} };
      let keptRows = rows;
      const dropped = new Set<string>();
      if (key === "sessions" && keptRows.length > 0) {
        const { keep, drop } = partitionSessionRetention(
          keptRows,
          readMeta("liveInboxIdList"),
          readMeta("lastFocusedConversationId"),
          Date.now(),
        );
        keptRows = keep;
        for (const id of drop) dropped.add(id);
      }
      // Collections that bound themselves at boot (COLLECTION_RETENTION).
      const retain = COLLECTION_RETENTION[key];
      if (retain && keptRows.length > 0) {
        const { keep, drop } = retain(keptRows, Date.now());
        keptRows = keep;
        for (const id of drop) dropped.add(id);
      }
      const map: Record<string, any> = {};
      let anyTrimmed = false;
      for (const row of keptRows) {
        // Foreign documents persisted under the wrong collection (see validRow
        // in the registry) never enter the store or the shadow; dropping the
        // row key is how the prune reaches disk.
        if (validRow && !validRow(row)) {
          dropped.add(row._id);
          continue;
        }
        // Trimmed on the way in (registry hydrateRow). The shadow holds the
        // trimmed row (the original would pin the dropped bytes); the row key
        // is rewritten below so disk shrinks too.
        const kept = hydrateRow ? hydrateRow(row, hydrateCtx) : row;
        if (kept !== row) anyTrimmed = true;
        map[row._id] = kept; shadow.set(row._id, kept);
      }
      if (anyTrimmed) {
        for (const row of Object.values(map)) {
          scheduleWrite(collectionRowKey(key, String(row._id)), () => JSON.stringify(row));
        }
      }
      for (const id of dropped) scheduleRemove(collectionRowKey(key, id));
      if (hadLegacyBlob) {
        // Split the leftover whole-table blob into per-row keys so the next
        // heartbeat cannot stringify the table again.
        if (!anyTrimmed) {
          for (const row of Object.values(map)) {
            scheduleWrite(collectionRowKey(key, String(row._id)), () => JSON.stringify(row));
          }
        }
        dropLegacyBlob(collectionBlobKey(key));
      }
      if (Object.keys(map).length > 0) {
        result[key] = map;
        hasData = true;
      }
      lastPersisted.set(key, shadow);
    }

    for (const key of metaKeys) {
      if (PER_ROW_META_KEYS.has(key)) continue;
      const raw = byKey.get(META_PREFIX + key);
      if (raw == null) continue;
      result[key] = JSON.parse(raw);
      hasData = true;
    }

    // conversations is the sessions twin. Load per-row keys (and a leftover
    // whole-map blob), then apply the same retention policy.
    if (!wanted || wanted.has("conversations")) {
      const convPrefix = META_PREFIX + "conversations:";
      const convBlobKey = META_PREFIX + "conversations";
      const convMap: Record<string, any> = {};
      for (const [storageKey, raw] of byKey) {
        if (!storageKey.startsWith(convPrefix) || raw == null) continue;
        try {
          const row = JSON.parse(raw);
          if (row?._id != null) convMap[row._id] = row;
        } catch { /* skip a corrupt row */ }
      }
      const convBlob = byKey.get(convBlobKey);
      let hadConvBlob = false;
      if (convBlob != null) {
        hadConvBlob = true;
        try {
          const parsed = JSON.parse(convBlob);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const row of Object.values(parsed) as any[]) {
              if (row?._id != null && convMap[row._id] == null) convMap[row._id] = row;
            }
          }
        } catch { /* drop a corrupt blob; per-row keys still load */ }
      }
      if (Object.keys(convMap).length > 0) {
        const { keep, drop } = partitionSessionRetention(
          Object.values(convMap),
          readMeta("liveInboxIdList"),
          readMeta("lastFocusedConversationId"),
          Date.now(),
        );
        const pruned: Record<string, any> = {};
        const shadow = new Map<string, any>();
        for (const row of keep) {
          pruned[row._id] = row;
          shadow.set(row._id, row);
        }
        result.conversations = pruned;
        lastPersisted.set("conversations", shadow);
        hasData = true;
        for (const id of drop) scheduleRemove(convPrefix + id);
        if (hadConvBlob) {
          for (const row of keep) {
            scheduleWrite(convPrefix + String(row._id), () => JSON.stringify(row));
          }
          dropLegacyBlob(convBlobKey);
        }
      } else {
        lastPersisted.set("conversations", new Map());
      }
    }

  if (result.pending && typeof result.pending === "object") {
    result.pending = expireExcludeTombstones(result.pending, Date.now());
  }

  if (result.pending) overlayHeldLocks(result);
  return hasData ? result : null;
}

// Same bytes as loadCache, on this thread. expo-sqlite's kv-store exposes
// getItemSync; using it at module eval means the store already holds sessions
// before React's first paint — kill-and-reopen then looks like web/desktop.
export function loadCacheSync(
  keys?: readonly string[],
  _context: Record<string, any> = {},
): Record<string, any> | null {
  if (!Storage || typeof Storage.getItemSync !== "function") return null;
  if (typeof Storage.getAllKeysSync !== "function") return null;
  if (!cacheAccess().serve) return null;
  try {
    const wanted = keys ? new Set(keys) : null;
    const db = openCacheDbSync();
    let byKey: Map<string, string | null>;
    if (db) {
      byKey = readRowsSync(db, readPlan(wanted));
      for (const key of byKey.keys()) {
        const scheduled = scheduledValue(key);
        if (scheduled !== undefined) byKey.set(key, scheduled);
      }
    } else {
      byKey = new Map<string, string | null>();
      for (const key of collectReadKeys(Storage.getAllKeysSync() as string[], wanted)) {
        byKey.set(key, scheduledValue(key) ?? Storage.getItemSync(key));
      }
    }
    return materializeLoadedCache(byKey, wanted);
  } catch {
    return null;
  }
}

export function loadPaintCacheSync(): Record<string, any> | null {
  if (!Storage || typeof Storage.getItemSync !== "function") return null;
  if (!cacheAccess().serve) return null;
  const t0 = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  try {
    const readMeta = (key: string): any => {
      try {
        const raw = scheduledValue(META_PREFIX + key) ?? Storage.getItemSync(META_PREFIX + key);
        return raw == null ? undefined : JSON.parse(raw);
      } catch { return undefined; }
    };
    const liveInboxIdList = readMeta("liveInboxIdList");
    const lastFocusedConversationId = readMeta("lastFocusedConversationId");
    const teamInboxIdSnapshot = readMeta("teamInboxIdSnapshot");
    const clientState = readMeta("clientState");
    const pending = readMeta("pending");
    const collapsedSections = readMeta("collapsedSections");
    const ids = new Set<string>();
    if (Array.isArray(liveInboxIdList)) {
      for (const id of liveInboxIdList) if (typeof id === "string") ids.add(id);
    }
    if (typeof lastFocusedConversationId === "string") ids.add(lastFocusedConversationId);
    if (Array.isArray(teamInboxIdSnapshot?.ids)) {
      for (const id of teamInboxIdSnapshot.ids) if (typeof id === "string") ids.add(id);
    }

    if (ids.size === 0) {
      // No live-set pointer on disk: scan just the paint keys, not the whole
      // critical set (conversations twin, feed, drafts, roster, …).
      return loadCacheSync([
        "sessions",
        "clientState",
        "pending",
        "collapsedSections",
        "liveInboxIdList",
        "lastFocusedConversationId",
        "teamInboxIdSnapshot",
      ]);
    }

    const sessions: Record<string, any> = {};
    for (const id of ids) {
      const raw = scheduledValue(collectionRowKey("sessions", id)) ?? Storage.getItemSync(collectionRowKey("sessions", id));
      if (raw == null) continue;
      try {
        const row = JSON.parse(raw);
        if (row?._id) sessions[row._id] = row;
      } catch { /* skip a corrupt row */ }
    }
    const result: Record<string, any> = {};
    if (Object.keys(sessions).length > 0) result.sessions = sessions;
    if (liveInboxIdList != null) result.liveInboxIdList = liveInboxIdList;
    if (lastFocusedConversationId != null) result.lastFocusedConversationId = lastFocusedConversationId;
    if (teamInboxIdSnapshot != null) result.teamInboxIdSnapshot = teamInboxIdSnapshot;
    if (clientState != null) result.clientState = clientState;
    if (pending != null) result.pending = pending;
    if (collapsedSections != null) result.collapsedSections = collapsedSections;
    if (Object.keys(result).length === 0) return null;
    const dt = Math.round((typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - t0);
    console.log(`[boot] ${dt}ms paintCache sessions=${Object.keys(sessions).length} ids=${ids.size}`);
    return result;
  } catch {
    return null;
  }
}

export async function loadCache(keys?: readonly string[], context: Record<string, any> = {}): Promise<Record<string, any> | null> {
  if (!Storage) return null;
  try {
    const wanted = keys ? new Set(keys) : null;
    const access = cacheAccess();
    if (!access.serve) {
      // Same as web: no row is served without a matching persisted user row,
      // except the token principal's own pending input, which is keyed by its
      // owner and survives the purge of everyone else's rows.
      if (purging) await purging;
      const principal = access.principal;
      const wantsPending = !wanted || wanted.has("pendingMessages") || wanted.has("queuedMessages");
      const claimed = context.currentUser?._id;
      if (!principal || !wantsPending || (claimed !== undefined && claimed !== principal)) return null;
      const pendingMessages = await loadPendingInput(principal);
      if (Object.keys(pendingMessages).length === 0) return null;
      return { pendingMessages, queuedMessages: queuedMessagesFromPending(pendingMessages) };
    }
    const db = await openCacheDb();
    let byKey: Map<string, string | null>;
    if (db) {
      byKey = await readRows(db, readPlan(wanted));
    } else {
      const allKeys = await storageKeys();
      byKey = new Map(await Storage.multiGet(collectReadKeys(allKeys, wanted))) as Map<string, string | null>;
    }
    const result: Record<string, any> = materializeLoadedCache(byKey, wanted) ?? {};
    let hasData = Object.keys(result).length > 0;

    if (!wanted || wanted.has("pendingMessages") || wanted.has("queuedMessages")) {
      const rawUser = await Storage.getItem(META_PREFIX + "currentUser");
      const ownerId = context.currentUser?._id ?? result.currentUser?._id ?? (rawUser ? JSON.parse(rawUser)?._id : undefined);
      if (ownerId) {
        result.pendingMessages = await loadPendingInput(ownerId);
        result.queuedMessages = queuedMessagesFromPending(result.pendingMessages);
        hasData = true;
      }
    }

    if (result.pending) overlayHeldLocks(result);
  return hasData ? result : null;
  } catch {
    return null;
  }
}

export function setHydrating(v: boolean) {
  _hydrating = v;
}

/** The rows held for one split query at the last flush, with their hashes. */
export async function loadSplitRows(name: string): Promise<Array<{ id: string; hash: string; row: unknown }>> {
  if (!Storage || !cacheAccess().serve) return [];
  const prefix = SPLIT_PREFIX + name + ":";
  const t0 = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  try {
    const db = await openCacheDb();
    let entries: Array<[string, string | null]>;
    if (db) {
      entries = [...(await readRows(db, { prefixes: [prefix], exact: [] }))];
    } else {
      entries = await Storage.multiGet((await storageKeys()).filter((k) => k.startsWith(prefix)));
    }
    const out: Array<{ id: string; hash: string; row: unknown }> = [];
    for (const [key, raw] of entries) {
      const cut = raw?.indexOf("\n") ?? -1;
      if (!raw || cut < 1) continue;
      try {
        out.push({ id: key.slice(prefix.length), hash: raw.slice(0, cut), row: JSON.parse(raw.slice(cut + 1)) });
      } catch { /* a corrupt row is refetched with the whole result */ }
    }
    const dt = Math.round((typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - t0);
    console.log(`[boot] ${dt}ms splitRows ${name} rows=${out.length}`);
    return out;
  } catch {
    return [];
  }
}

/** Write the rows that changed since the last flush and drop the ones that left. */
export function persistSplitRows(name: string, upserts: Array<{ id: string; hash: string; row: unknown }>, removes: readonly string[]): void {
  if (!Storage) return;
  const prefix = SPLIT_PREFIX + name + ":";
  for (const { id, hash, row } of upserts) scheduleWrite(prefix + id, () => hash + "\n" + JSON.stringify(row));
  for (const id of removes) scheduleRemove(prefix + id);
}

// -- Per-conversation message cache --

export type CachedConversation = {
  messages: any[];
  pagination: any;
  latestTimestamp: number;
  userMessages?: any[];
};

async function loadUserMessages(convId: string): Promise<any[] | undefined> {
  try {
    const raw = scheduledValue(CONVUSERMSG_PREFIX + convId) ?? await Storage.getItem(CONVUSERMSG_PREFIX + convId);
    return raw == null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export async function loadConversationMessages(convId: string): Promise<CachedConversation | null> {
  if (!Storage || !cacheAccess().serve) return null;
  try {
    const userMessages = await loadUserMessages(convId);
    const raw = scheduledValue(CONVMSG_PREFIX + convId) ?? await Storage.getItem(CONVMSG_PREFIX + convId);
    if (raw == null) return userMessages ? { messages: [], pagination: undefined, latestTimestamp: 0, userMessages } : null;
    const row = JSON.parse(raw);
    return { messages: row.messages, pagination: row.pagination, latestTimestamp: row.latestTimestamp, userMessages };
  } catch {
    return null;
  }
}

export function writeConversationUserMessages(convId: string, userMessages: any[]) {
  if (!Storage || _hydrating) return;
  scheduleWrite(CONVUSERMSG_PREFIX + convId, () => JSON.stringify(userMessages));
}

export function writeConversationMessages(convId: string, messages: any[], pagination: any) {
  if (!Storage || _hydrating) return;
  // Everything runs at flush time: the array is the store's own, finalized by
  // then, and a spread over thousands of rows would overflow the call stack.
  scheduleWrite(CONVMSG_PREFIX + convId, () => {
    const tail = persistedMessageTail(messages, pagination);
    let latestTimestamp = 0;
    for (const m of tail.messages) if ((m?.timestamp || 0) > latestTimestamp) latestTimestamp = m.timestamp;
    return JSON.stringify({ messages: tail.messages, pagination: tail.pagination, latestTimestamp });
  });
}

// -- Dispatch outbox: persist server-bound mutations until acknowledged --
// Stored as a single JSON array. Each mutation is a read-modify-write on that
// blob, so concurrent enqueue/remove calls must be serialized — otherwise two
// in-flight calls read the same stale array and the second clobbers the first.
// We chain every mutation onto a single tail promise to enforce ordering.

async function readOutbox(): Promise<OutboxEntry[]> {
  if (!Storage) return [];
  const raw = await Storage.getItem(OUTBOX_KEY);
  if (raw == null) return [];
  return JSON.parse(raw) as OutboxEntry[];
}

let _outboxQueue: Promise<unknown> = Promise.resolve();

function mutateOutbox(transform: (entries: OutboxEntry[]) => OutboxEntry[]) {
  if (!Storage) return;
  _outboxQueue = _outboxQueue
    .then(() => readOutbox())
    .then((entries) => Storage.setItem(OUTBOX_KEY, JSON.stringify(transform(entries))))
    .catch(() => {});
}

export function enqueueDispatch(entry: OutboxEntry) {
  mutateOutbox((entries) => [...entries.filter((e) => e.id !== entry.id), entry]);
}

// The phone has one window on its outbox, so nothing removes a row between the
// engine's read and its rewrite; the serialized queue keeps the same contract
// as web's (a removed row stays removed).
export async function updateDispatch(id: string, edit: (entry: OutboxEntry) => OutboxEntry | undefined): Promise<void> {
  mutateOutbox((entries) => entries.map((e) => (e.id === id ? edit(e) ?? e : e)));
  await _outboxQueue;
}

export function removeDispatch(id: string) {
  mutateOutbox((entries) => entries.filter((e) => e.id !== id));
}

export async function loadOutbox(): Promise<OutboxEntry[]> {
  try {
    // Drain queued writes first so the read reflects every prior enqueue/remove.
    await _outboxQueue;
    return (await readOutbox()).sort((a, b) => a.ts - b.ts);
  } catch {
    return [];
  }
}

// Web-only surface, stubbed for Metro: the retired browser v2 databases never
// existed on native.
export async function salvageLocalFirstV2Data(): Promise<number> {
  return 0;
}

// -- Cache ownership --
//
// The disk cache belongs to the account whose user row it holds
// (meta:currentUser) and is served only when the stored token names that
// account; the rule is cacheOwnershipRule, the same one web applies. The app
// installs the token reader at its entry (mobile/lib/cachePrincipal), before
// the store's first synchronous paint read. Without one installed (tests, a
// bundle that never wires it) every read serves, as before.
export type CachePrincipal = { principal: string | null; tokenState: AuthTokenState };
let principalSource: (() => CachePrincipal) | null = null;
// The principal this process already confirmed as the cache's owner. Reset by
// every purge, which the app runs at each sign-out and account change, so the
// keychain is read once per account rather than once per conversation open.
let servedTo: string | null = null;

export function setCachePrincipalSource(source: (() => CachePrincipal) | null): void {
  principalSource = source;
  servedTo = null;
}

function readCachePrincipal(): CachePrincipal {
  try {
    return principalSource!();
  } catch {
    return { principal: null, tokenState: "unreadable" };
  }
}

function diskOwnerSync(): string | null {
  try {
    const raw = scheduledValue(META_PREFIX + "currentUser") ?? Storage.getItemSync(META_PREFIX + "currentUser");
    const id = raw == null ? null : JSON.parse(raw)?._id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

// Anything on disk besides the principal's own pending input. A cache holding
// nothing else is a fresh cache with their journal in it, and purging it
// again on every read would cost a delete per launch for nothing.
function hasForeignRowsSync(principal: string | null): boolean {
  const keep = principal ? `${PENDING_INPUT_PREFIX}${principal}:` : null;
  try {
    const db = openCacheDbSync();
    if (db) {
      const { where, params } = ownedKeysWhere(keep);
      return db.getFirstSync(`SELECT 1 AS hit FROM storage WHERE ${where} LIMIT 1`, params) != null;
    }
    return (Storage.getAllKeysSync() as string[]).some((key) => isPurgeable(key, keep));
  } catch {
    return true;
  }
}

/** Whether this read may serve the disk cache, and the token's principal when
 *  it names one. A cache someone else owns is purged before anything reads it. */
function cacheAccess(): { serve: boolean; principal: string | null } {
  // The owner row is read synchronously; a binary without kv-store's sync API
  // has no paint read either and keeps serving as before.
  if (!principalSource || !Storage || typeof Storage.getItemSync !== "function") return { serve: true, principal: null };
  if (servedTo !== null) return { serve: true, principal: servedTo };
  const { principal, tokenState } = readCachePrincipal();
  const verdict = cacheOwnershipVerdict({ principal, owner: diskOwnerSync(), tokenState });
  if (verdict === "serve") {
    servedTo = principal;
    return { serve: true, principal };
  }
  if (verdict === "withhold") {
    console.warn(`[cache] the stored token is ${tokenState}; keeping the cache as it is`);
    return { serve: false, principal: null };
  }
  if (hasForeignRowsSync(principal)) void purgeLocalCache({ keepPendingInputFor: principal });
  return { serve: false, principal };
}

// Sign-out and every account change purge; concurrent callers share one delete.
let purging: Promise<void> | null = null;

/** Delete everything this module persisted. `keepPendingInputFor` keeps that
 *  principal's own typed-but-unsent messages (a purge from under a signed-in
 *  account); sign-out passes nothing and keeps nothing. */
export function purgeLocalCache(opts?: { keepPendingInputFor?: string | null; reason?: string; detail?: Record<string, unknown> }): Promise<void> {
  if (purging) return purging;
  purging = purgeLocalCacheNow(opts?.keepPendingInputFor ?? null).finally(() => { purging = null; });
  return purging;
}

async function purgeLocalCacheNow(keep: string | null): Promise<void> {
  servedTo = null;
  if (!Storage) return;
  // Nothing queued for the cache being purged may land after the delete.
  writes.clearScheduled();
  await writes.settleInflight();
  await _outboxQueue.catch(() => {});
  lastPersisted.clear();
  droppedLegacyBlobs.clear();
  const keepPrefix = keep ? `${PENDING_INPUT_PREFIX}${keep}:` : null;
  // The kept principal's journal batches become keyed rows first, so the
  // delete below leaves their typed messages in place.
  if (keep) await flushPendingInputJournal().catch(() => {});
  await deleteOwnedKeys(keepPrefix);
  // The journal store holds batches only; drop every other owner's.
  if (PendingStorage && PendingStorage !== Storage) {
    for (const batch of readPendingMessageJournal(pendingJournalStorage)) {
      if (batch.ownerId !== keep) PendingStorage.removeItemSync(batch.key);
    }
  }
}

async function deleteOwnedKeys(keepPrefix: string | null): Promise<void> {
  const db = await openCacheDb();
  if (db) {
    const { where, params } = ownedKeysWhere(keepPrefix);
    await db.runAsync(`DELETE FROM storage WHERE ${where}`, params);
    return;
  }
  for (const key of await storageKeys()) {
    if (isPurgeable(key, keepPrefix)) await Storage.removeItem(key);
  }
}

// Mobile runs one process on one connection, so a schema upgrade is never
// blocked by another window. Present so the store wires one code path.
export function setUpgradeBlockedListener(_fn: ((blocked: boolean) => void) | null) {}

// Names the web's cross-window sync lock and channel (syncReplication.ts).
// Mobile has one process and no other window to elect against, so any value
// does; the real one lives in idbCache.ts beside the Dexie schema.
export const CACHE_SCHEMA_VERSION = 0;
