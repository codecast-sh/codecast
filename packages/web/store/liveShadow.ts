// Shadow mode for sharding liveElements (dev flag: localStorage
// LIVE_SHARD_SHADOW=1, off by default). The store keeps liveElements flat;
// with the flag on, every write that touches it also lands on a sharded twin
// (the rows and the lock homes the engine would use with `large: true`), and
// the twin is checked against the flat store right after: the touched rows,
// the row count, the touched locks, and each touched doc's rows as the board
// and sheet readers group them. A mismatch is logged with the action and its
// patches and kept on window.__liveShadow, so a flip to large can be tried on
// real use before it ships.
import {
  SHARD_PENDING_KEY,
  applySyncTableSharded,
  deleteRow,
  emptySharded,
  forEachLock,
  forEachRow,
  isSharded,
  lockOf,
  lockRowId,
  rowCount,
  rowOf,
  setLock,
  setRow,
  shardify,
  type PendingEntry,
  type Sharded,
} from "@platform/engine";

const KEY = "liveElements";
const LOCK_PREFIX = `${KEY}:`;
const KEEP_MISMATCHES = 50;

type Mismatch = { action: string; what: string; patches: unknown[] };
type ShadowStats = { checks: number; syncs: number; mismatches: Mismatch[] };

let enabled: boolean | null = null;
function shadowOn(): boolean {
  if (enabled === null) {
    try {
      enabled = typeof localStorage !== "undefined" && localStorage.getItem("LIVE_SHARD_SHADOW") === "1";
    } catch {
      enabled = false;
    }
  }
  return enabled;
}

let twinRows: Sharded | null = null;
// The flat table and lock map the last sync produced, which the twin already
// ran itself (shadowSyncTable): a write that lands exactly those is checked,
// not re-seeded. Matched by identity, so a sync that wrote nothing never
// vouches for a later write.
let syncedTable: unknown = null;
let syncedPending: unknown = null;
// The twin's lock homes, as a state the engine's lock accessors read.
let twinLocks: { pending: Record<string, PendingEntry>; [SHARD_PENDING_KEY]: Record<string, Sharded<PendingEntry>> } | null = null;
const stats: ShadowStats = { checks: 0, syncs: 0, mismatches: [] };

function seedRows(state: any): void {
  twinRows = shardify(state?.[KEY] ?? {});
}
function seedLocks(state: any): void {
  twinLocks = { pending: {}, [SHARD_PENDING_KEY]: { [KEY]: emptySharded() } };
  forEachLock(state, KEY, (key, entry) => setLock(twinLocks, KEY, lockRowId(key, entry).id, key, entry));
}

function note(action: string, what: string, patches: unknown[]): void {
  stats.mismatches.push({ action, what, patches });
  if (stats.mismatches.length > KEEP_MISMATCHES) stats.mismatches.shift();
  console.error(`[live-shadow] ${what} after ${action}`, patches);
}

type DocGroups = Map<string, Map<string, string>>;
function groupDoc(coll: unknown, docId: string): DocGroups {
  const out: DocGroups = new Map();
  forEachRow(coll as any, (row: any, id) => {
    if (row?.doc_id !== docId) return;
    const layer = String(row.layer ?? "main");
    let g = out.get(layer);
    if (!g) out.set(layer, (g = new Map()));
    g.set(String(row.key), id);
  });
  return out;
}
function sameGroups(a: DocGroups, b: DocGroups): boolean {
  if (a.size !== b.size) return false;
  for (const [layer, ga] of a) {
    const gb = b.get(layer);
    if (!gb || gb.size !== ga.size) return false;
    for (const [k, id] of ga) if (gb.get(k) !== id) return false;
  }
  return true;
}

/** Land one write's liveElements patches on the twin and check it against `state`. */
export function checkLiveShadow(patches: readonly any[], state: any, action = "sync"): void {
  // Registered large, the store is itself what the twin stands in for: there is no flat side to check.
  if (isSharded(state?.[KEY])) return;
  const rowIds = new Set<string>();
  const lockKeys = new Set<string>();
  let wholeRows = false;
  let wholeLocks = false;
  for (const p of patches) {
    const path = p.path as (string | number)[];
    if (path[0] === KEY) {
      if (path.length === 1) wholeRows = true;
      else rowIds.add(String(path[1]));
    } else if (path[0] === "pending") {
      if (path.length === 1) wholeLocks = true;
      else if (String(path[1]).startsWith(LOCK_PREFIX)) lockKeys.add(String(path[1]));
    }
  }
  if (!wholeRows && !wholeLocks && rowIds.size === 0 && lockKeys.size === 0) return;
  const rowsSynced = syncedTable !== null && syncedTable === state?.[KEY];
  const locksSynced = syncedPending !== null && syncedPending === state?.pending;
  syncedTable = null;
  syncedPending = null;
  if (!twinRows || (wholeRows && !rowsSynced)) seedRows(state);
  if (!twinLocks || (wholeLocks && !locksSynced)) seedLocks(state);
  const flat = state?.[KEY] ?? {};
  for (const id of rowIds) {
    const row = flat[id];
    if (row === undefined) deleteRow(twinRows!, id);
    else setRow(twinRows!, id, row);
  }
  for (const key of lockKeys) {
    const entry = state?.pending?.[key] as PendingEntry | undefined;
    setLock(twinLocks!, KEY, lockRowId(key, entry ?? { type: "field" }).id, key, entry);
    // A cleared lock's row id depends on its type; clear both readings.
    if (entry === undefined) setLock(twinLocks!, KEY, lockRowId(key, { type: "exclude" }).id, key, undefined);
  }

  stats.checks++;
  const touched = wholeRows ? Object.keys(flat) : [...rowIds];
  for (const id of touched) {
    if (!same(rowOf(twinRows!, id), flat[id])) note(action, `row ${id} differs`, patches as unknown[]);
  }
  const flatCount = Object.keys(flat).length;
  const twinCount = rowCount(twinRows!);
  if (flatCount !== twinCount) note(action, `row count ${twinCount} sharded vs ${flatCount} flat`, patches as unknown[]);
  if (wholeLocks) {
    for (const key in state?.pending ?? {}) if (key.startsWith(LOCK_PREFIX)) lockKeys.add(key);
  }
  for (const key of lockKeys) {
    const entry = state?.pending?.[key] as PendingEntry | undefined;
    const id = lockRowId(key, entry ?? { type: "field" }).id;
    const twin = lockOf(twinLocks!, KEY, id, key);
    if (!same(twin, entry)) note(action, `lock ${key} differs: sharded ${JSON.stringify(twin)} vs flat ${JSON.stringify(entry)}`, patches as unknown[]);
  }
  const docs = new Set<string>();
  for (const id of touched) {
    const docId = (flat[id] ?? rowOf(twinRows!, id))?.doc_id ?? String(id).split("|")[0];
    if (docId) docs.add(docId);
  }
  for (const docId of docs) {
    if (!sameGroups(groupDoc(flat, docId), groupDoc(twinRows, docId))) note(action, `doc ${docId} groups differ`, patches as unknown[]);
  }
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * A feed answer for liveElements, as the flat store took it (`table`,
 * `pending`): the twin runs the engine's sharded sync on the same rows and its
 * own locks, and the two results must hold the same rows and locks.
 */
export function shadowSyncTable(
  field: string,
  incoming: readonly any[],
  opts: Parameters<typeof applySyncTableSharded>[4],
  table: Record<string, any>,
  pending: Record<string, PendingEntry>,
): void {
  if (field !== KEY || !shadowOn() || !twinRows || !twinLocks) return;
  try {
    const before = twinLocks[SHARD_PENDING_KEY][KEY];
    const out = applySyncTableSharded(KEY, incoming as any[], before, twinRows, opts);
    twinRows = out.table;
    twinLocks[SHARD_PENDING_KEY][KEY] = out.pending ?? emptySharded();
    syncedTable = table;
    syncedPending = pending;
    stats.syncs++;
    const action = `syncTable(${incoming.length} rows${opts?.isDelta ? ", delta" : ""})`;
    const ids = new Set([...Object.keys(table), ...incoming.map((r) => String(r._id))]);
    for (const id of ids) if (!same(rowOf(twinRows, id), table[id])) note(action, `row ${id} differs`, []);
    if (rowCount(twinRows) !== Object.keys(table).length) note(action, `row count ${rowCount(twinRows)} sharded vs ${Object.keys(table).length} flat`, []);
    let flatLocks = 0;
    for (const key in pending) {
      if (!key.startsWith(LOCK_PREFIX)) continue;
      flatLocks++;
      const twin = lockOf(twinLocks, KEY, lockRowId(key, pending[key]).id, key);
      if (!same(twin, pending[key])) note(action, `lock ${key} differs: sharded ${JSON.stringify(twin)} vs flat ${JSON.stringify(pending[key])}`, []);
    }
    let twinLockCount = 0;
    forEachLock(twinLocks, KEY, () => { twinLockCount++; });
    if (twinLockCount !== flatLocks) note(action, `lock count ${twinLockCount} sharded vs ${flatLocks} flat`, []);
  } catch (error) {
    console.error("[live-shadow] sync check failed", error);
  }
}

/** A store write binding that runs the shadow check first when the flag is on. */
export function withLiveShadow<F extends (patches: any[], state: any, meta?: { action?: string }) => any>(fn: F): F {
  return ((patches: any[], state: any, meta?: { action?: string }) => {
    if (shadowOn()) {
      try {
        checkLiveShadow(patches, state, meta?.action);
      } catch (error) {
        console.error("[live-shadow] check failed", error);
      }
    }
    return fn(patches, state, meta);
  }) as F;
}

/** Test hooks: force the flag, and start over. */
export function _setLiveShadowForTests(on: boolean): void {
  enabled = on;
  twinRows = null;
  twinLocks = null;
  syncedTable = null;
  syncedPending = null;
  stats.checks = 0;
  stats.syncs = 0;
  stats.mismatches.length = 0;
}
export function _liveShadowStats(): ShadowStats {
  return stats;
}
/** Test hook: corrupt the twin (a row lost), to prove a mismatch is reported. */
export function _dropTwinRowForTests(id: string): void {
  if (twinRows) deleteRow(twinRows, id);
}

if (typeof window !== "undefined") (window as any).__liveShadow = stats;
