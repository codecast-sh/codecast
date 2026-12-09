// Sharded collections: a collection registered `large` is held as
// Record<shard, Record<bucket, Record<id, row>>> so a write copies only the
// buckets it touches, never the whole id map. 256 shards ("§00".."§ff"), always
// present, and a symbol marker on the container; 16 buckets each ("0".."f"),
// created on first row. A row's place is a stable hash of its id.
//
// Everything outside a draft sees LOGICAL patches ([key, id, ...]), the paths
// an unsharded key would have produced (toLogicalPatches), so dispatch, locks,
// the outbox, persistence, replication and undo are shape-blind.
import type { Patch } from "mutative";
import type { PendingEntry } from "./types";

export const SHARD_COUNT = 256;
export const BUCKET_COUNT = 16;
export const SHARD_KEYS: readonly string[] = Array.from({ length: SHARD_COUNT }, (_, i) => "§" + i.toString(16).padStart(2, "0"));
const BUCKET_KEYS: readonly string[] = Array.from({ length: BUCKET_COUNT }, (_, i) => i.toString(16));
const SHARD_KEY_SET = new Set(SHARD_KEYS);

/** The key in `state` holding the locks of large keys, per store. */
export const SHARD_PENDING_KEY = "shardPending";

export type Leaf<T = any> = Record<string, T>;
export type Sharded<T = any> = Record<string, Record<string, Leaf<T>>>;
export type Coll<T = any> = Record<string, T> | Sharded<T>;

export const isShardKey = (key: string): boolean => SHARD_KEY_SET.has(key);

/** Where a row lives: its shard and bucket. FNV-1a of the id, then murmur3's finalizer so every bit mixes. */
export function shardPos(id: string): [string, string] {
  let x = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    x ^= id.charCodeAt(i);
    x = Math.imul(x, 0x01000193);
  }
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return [SHARD_KEYS[x & 0xff]!, BUCKET_KEYS[(x >>> 12) & 0xf]!];
}

// A container carries this enumerable symbol: object spread and mutative's
// copies keep it, for..in, Object.keys and JSON never see it, and no flat id
// map can hold it by accident (a row id is a string).
const SHARDED = Symbol.for("@platform/engine/sharded");

export function isSharded(value: unknown): value is Sharded {
  return value !== null && typeof value === "object" && (value as any)[SHARDED] === true;
}

export function emptySharded<T = any>(): Sharded<T> {
  const out: Sharded<T> = {};
  (out as any)[SHARDED] = true;
  for (const s of SHARD_KEYS) out[s] = {};
  return out;
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// A row is never a function, and only "__proto__" reads an inherited object,
// so a plain read settles every other case without an own-property check
// (which on a draft costs a proxy trap per row).
function readOwn<T>(o: Record<string, T>, k: string): T | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if ((typeof v === "function" || k === "__proto__") && !own(o, k)) return undefined;
  return v;
}

/** A flat id map as a container; a container (or nothing) as itself / empty. */
export function shardify<T = any>(value: Coll<T> | null | undefined): Sharded<T> {
  if (isSharded(value)) return value;
  const out = emptySharded<T>();
  if (!value || typeof value !== "object") return out;
  for (const id in value as Record<string, T>) {
    const [s, b] = shardPos(id);
    (out[s]![b] ??= {})[id] = (value as Record<string, T>)[id]!;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Readers: both shapes
// ---------------------------------------------------------------------------

// A row an unmigrated writer put at a container's top level is that id's
// latest write until normalization moves it into its bucket: the accessors
// read it first, and a later setRow/deleteRow of the id replaces it, so
// writes in one draft land in program order as they do on a flat map.
const strayOf = <T>(coll: Sharded<T>, id: string): T | undefined =>
  SHARD_KEY_SET.has(id) ? undefined : readOwn(coll as unknown as Record<string, T>, id);

export function rowOf<T = any>(coll: Coll<T> | null | undefined, id: string): T | undefined {
  if (!coll || typeof coll !== "object") return undefined;
  if (isSharded(coll)) {
    const stray = strayOf(coll as Sharded<T>, id);
    if (stray !== undefined) return stray;
    const [s, b] = shardPos(id);
    const leaf = (coll as Sharded<T>)[s]?.[b];
    return leaf ? readOwn(leaf, id) : undefined;
  }
  return readOwn(coll as Record<string, T>, id);
}

export function hasRow(coll: Coll | null | undefined, id: string): boolean {
  if (!coll || typeof coll !== "object") return false;
  if (isSharded(coll)) {
    if (strayOf(coll as Sharded, id) !== undefined) return true;
    const [s, b] = shardPos(id);
    const leaf = (coll as Sharded)[s]?.[b];
    return !!leaf && own(leaf, id);
  }
  return own(coll, id);
}

/** Every bucket record (one record for a flat collection). */
export function leavesOf<T = any>(coll: Coll<T> | null | undefined): Leaf<T>[] {
  if (!coll || typeof coll !== "object") return [];
  if (!isSharded(coll)) return [coll as Leaf<T>];
  const out: Leaf<T>[] = [];
  for (const s of SHARD_KEYS) {
    const shard = (coll as Sharded<T>)[s];
    if (!shard) continue;
    for (const b in shard) out.push(shard[b]!);
  }
  return out;
}

export function forEachRow<T = any>(coll: Coll<T> | null | undefined, fn: (row: T, id: string) => void): void {
  for (const leaf of leavesOf(coll)) for (const id in leaf) fn(leaf[id]!, id);
}

export function rowsOf<T = any>(coll: Coll<T> | null | undefined): T[] {
  const out: T[] = [];
  forEachRow(coll, (row) => out.push(row));
  return out;
}

export function rowIds(coll: Coll | null | undefined): string[] {
  const out: string[] = [];
  forEachRow(coll, (_row, id) => out.push(id));
  return out;
}

export function rowCount(coll: Coll | null | undefined): number {
  let n = 0;
  for (const leaf of leavesOf(coll)) for (const _ in leaf) n++;
  return n;
}

/** A flat id → row copy (O(N)): for wire and disk formats that are flat. */
export function flatRows<T = any>(coll: Coll<T> | null | undefined): Record<string, T> {
  if (!isSharded(coll)) return (coll ?? {}) as Record<string, T>;
  const out: Record<string, T> = {};
  forEachRow(coll, (row, id) => { out[id] = row; });
  return out;
}

/**
 * A value derived per bucket, cached by bucket ref: a change re-derives only
 * the buckets it touched. Returns one result per bucket (one for flat).
 */
export function makeLeafMemo<T, R>(perLeaf: (leaf: Leaf<T>) => R): (coll: Coll<T> | null | undefined) => R[] {
  const cache = new WeakMap<object, R>();
  return (coll) => leavesOf(coll).map((leaf) => {
    let r = cache.get(leaf);
    if (r === undefined && !cache.has(leaf)) {
      r = perLeaf(leaf);
      cache.set(leaf, r);
    }
    return r as R;
  });
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------

/** Write a row into a draft (or any mutable) collection of either shape. */
export function setRow<T = any>(coll: Coll<T>, id: string, row: T): void {
  if (!isSharded(coll)) {
    (coll as Record<string, T>)[id] = row;
    return;
  }
  if (strayOf(coll as Sharded<T>, id) !== undefined) delete (coll as any)[id];
  const [s, b] = shardPos(id);
  const shard = ((coll as Sharded<T>)[s] ??= {});
  const leaf = shard[b];
  if (leaf) leaf[id] = row;
  else shard[b] = { [id]: row };
}

export function deleteRow(coll: Coll, id: string): void {
  if (!isSharded(coll)) {
    delete (coll as Record<string, unknown>)[id];
    return;
  }
  if (strayOf(coll as Sharded, id) !== undefined) delete (coll as any)[id];
  const [s, b] = shardPos(id);
  const leaf = (coll as Sharded)[s]?.[b];
  if (leaf && own(leaf, id)) delete leaf[id];
}

/**
 * Copy-on-write edits of an immutable container: each touched shard and
 * bucket is copied once, everything else keeps its identity.
 */
export function shardedEditor<T = any>(base: Sharded<T> | null | undefined) {
  const root = base ?? emptySharded<T>();
  let top: Sharded<T> | null = null;
  const shards = new Set<string>();
  const leaves = new Set<string>();
  const writable = (id: string): Leaf<T> => {
    const [s, b] = shardPos(id);
    return leafAt(s, b);
  };
  const leafAt = (s: string, b: string): Leaf<T> => {
    if (!top) top = { ...root };
    if (!shards.has(s)) {
      shards.add(s);
      top[s] = { ...(top[s] ?? {}) };
    }
    const lk = s + b;
    if (!leaves.has(lk)) {
      leaves.add(lk);
      top[s]![b] = { ...(top[s]![b] ?? {}) };
    }
    return top[s]![b]!;
  };
  return {
    get: (id: string): T | undefined => rowOf(top ?? root, id),
    /** `at` positions the entry (a lock is placed by its row id, keyed by its lock key). */
    set(id: string, row: T, at: string = id) { writable(at)[id] = row; },
    delete(id: string, at: string = id) {
      const [s, b] = shardPos(at);
      const leaf = (top ?? root)[s]?.[b];
      if (!leaf || !own(leaf, id)) return;
      delete writable(at)[id];
    },
    /** Replace one bucket wholesale. */
    putLeaf(s: string, b: string, leaf: Leaf<T>) {
      if (!top) top = { ...root };
      if (!shards.has(s)) {
        shards.add(s);
        top[s] = { ...(top[s] ?? {}) };
      }
      leaves.add(s + b);
      top[s]![b] = leaf;
    },
    changed: () => top !== null,
    done: (): Sharded<T> => top ?? root,
  };
}

/** One row set (or removed, row undefined) in an immutable collection of either shape. */
export function withRow<T = any>(coll: Coll<T> | null | undefined, id: string, row: T | undefined): Coll<T> {
  if (isSharded(coll)) {
    const ed = shardedEditor<T>(coll);
    if (row === undefined) ed.delete(id);
    else ed.set(id, row);
    return ed.done();
  }
  const flat = (coll ?? {}) as Record<string, T>;
  if (row === undefined) {
    if (!own(flat, id)) return flat;
    const { [id]: _gone, ...rest } = flat;
    return rest;
  }
  return { ...flat, [id]: row };
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/**
 * Every row whose ref differs between two collections (either shape, either
 * side may be missing). Two containers diff by identity, descending only into
 * changed shards and buckets.
 */
export function diffRows<T = any>(
  prev: Coll<T> | null | undefined,
  next: Coll<T> | null | undefined,
  onRow: (id: string, before: T | undefined, after: T | undefined) => void,
): void {
  if (prev === next) return;
  if (isSharded(prev) && isSharded(next)) {
    for (const s of SHARD_KEYS) {
      const ps = prev[s];
      const ns = next[s];
      if (ps === ns) continue;
      const buckets = new Set([...Object.keys(ps ?? {}), ...Object.keys(ns ?? {})]);
      for (const b of buckets) diffLeaf(ps?.[b], ns?.[b], onRow);
    }
    return;
  }
  diffLeaf(isSharded(prev) ? flatRows(prev) : (prev ?? undefined) as Leaf<T> | undefined,
    isSharded(next) ? flatRows(next) : (next ?? undefined) as Leaf<T> | undefined, onRow);
}

function diffLeaf<T>(
  prev: Leaf<T> | undefined,
  next: Leaf<T> | undefined,
  onRow: (id: string, before: T | undefined, after: T | undefined) => void,
): void {
  if (prev === next) return;
  if (prev) {
    for (const id in prev) {
      const after = next && own(next, id) ? next[id] : undefined;
      if (after !== prev[id]) onRow(id, prev[id], after);
    }
  }
  if (next) {
    for (const id in next) {
      if (prev && own(prev, id)) continue;
      onRow(id, undefined, next[id]);
    }
  }
}

// ---------------------------------------------------------------------------
// Normalization and logical patches
// ---------------------------------------------------------------------------

let warnedStray = false;

/**
 * The container `value` should be: a flat value (or nothing) resharded, and a
 * row written at a container's top level (an unmigrated writer) moved into
 * its bucket. The same ref when it is already well formed.
 */
export function normalizeSharded<T = any>(value: unknown): Sharded<T> {
  if (!isSharded(value)) return shardify(value as Coll<T> | undefined);
  let stray: string[] | null = null;
  for (const k in value) if (!SHARD_KEY_SET.has(k)) (stray ??= []).push(k);
  let missing = false;
  for (const s of SHARD_KEYS) if (!value[s]) { missing = true; break; }
  if (!stray && !missing) return value as Sharded<T>;
  if (stray && !warnedStray && typeof process !== "undefined" && process.env?.NODE_ENV !== "production") {
    warnedStray = true;
    console.warn(`[engine] a row was written at the top level of a sharded collection (${stray[0]}); use setRow`);
  }
  const ed = shardedEditor<T>(value as Sharded<T>);
  for (const k of stray ?? []) ed.set(k, (value as any)[k]);
  const out: Sharded<T> = { ...ed.done() };
  for (const k of stray ?? []) delete (out as any)[k];
  for (const s of SHARD_KEYS) out[s] ??= {};
  return out;
}

/**
 * Rewrite a write's patches into the paths an unsharded key would have
 * produced. A row-or-deeper path drops its shard and bucket; a write of a
 * whole bucket, shard or key expands into per-row add / replace / remove by
 * diffing the two states there (deeper patches under it are covered by the
 * diff). Paths of other keys pass through untouched.
 */
export function toLogicalPatches(
  patches: Patch[],
  prev: any,
  next: any,
  isLarge: (key: string) => boolean,
): Patch[] {
  const container = (path: (string | number)[]) =>
    path.length > 0 && path.length <= 3 && isLarge(String(path[0])) &&
    (path.length === 1 || isShardKey(String(path[1])));
  let any = false;
  const nodes = new Set<string>();
  for (const p of patches) {
    const path = p.path as (string | number)[];
    if (path.length > 0 && isLarge(String(path[0]))) any = true;
    if (container(path)) nodes.add(path.map(String).join("\u0000"));
  }
  if (!any) return patches;
  const covered = (path: (string | number)[]) => {
    if (nodes.size === 0) return false;
    for (let n = 1; n < path.length && n <= 3; n++) {
      if (nodes.has(path.slice(0, n).map(String).join("\u0000"))) return true;
    }
    return false;
  };
  const out: Patch[] = [];
  const done = new Set<string>();
  const emit = (key: string) => (id: string, b: unknown, a: unknown) => {
    if (a === undefined) out.push({ op: "remove", path: [key, id] } as Patch);
    else if (b === undefined) out.push({ op: "add", path: [key, id], value: a } as Patch);
    else out.push({ op: "replace", path: [key, id], value: a } as Patch);
  };
  for (const p of patches) {
    const path = p.path as (string | number)[];
    if (path.length === 0 || !isLarge(String(path[0]))) { out.push(p); continue; }
    const key = String(path[0]);
    if (path.length >= 2 && !isShardKey(String(path[1]))) {
      // A row written at the container's top level (moved to its bucket by
      // normalizeSharded) over a row the bucket held: a flat key calls that a
      // replace.
      if (path.length === 2 && p.op === "add" && hasRow(prev?.[key], String(path[1]))) out.push({ ...p, op: "replace" } as Patch);
      else out.push(p);
      continue;
    }
    if (covered(path)) continue;
    if (path.length >= 4) {
      out.push({ ...p, path: [key, ...path.slice(3)] } as Patch);
      continue;
    }
    const node = path.map(String).join("\u0000");
    if (done.has(node)) continue;
    done.add(node);
    const onRow = emit(key);
    if (path.length === 1) {
      diffRows(prev?.[key], next?.[key], onRow);
      continue;
    }
    const s = String(path[1]);
    const ps = prev?.[key]?.[s];
    const ns = next?.[key]?.[s];
    if (path.length === 3) {
      const b = String(path[2]);
      diffLeaf(ps?.[b], ns?.[b], onRow);
      continue;
    }
    if (ps === ns) continue;
    for (const b of new Set([...Object.keys(ps ?? {}), ...Object.keys(ns ?? {})])) diffLeaf(ps?.[b], ns?.[b], onRow);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Locks of large keys: state.shardPending[store] is a container of the same
// geometry, positioned by the lock's row id, mapping the unchanged lock key to
// its entry.
// ---------------------------------------------------------------------------

/** The store and row id a lock key names (field locks are store:id:field; ids may carry colons). */
export function lockRowId(key: string, entry: Pick<PendingEntry, "type"> | undefined): { store: string; id: string } {
  const first = key.indexOf(":");
  if (first === -1) return { store: key, id: "" };
  const store = key.slice(0, first);
  if (entry?.type === "field") {
    const last = key.lastIndexOf(":");
    return { store, id: last > first ? key.slice(first + 1, last) : key.slice(first + 1) };
  }
  return { store, id: key.slice(first + 1) };
}

export function lockOf(state: any, store: string, id: string, key: string): PendingEntry | undefined {
  const c = state?.[SHARD_PENDING_KEY]?.[store];
  if (c) {
    const [s, b] = shardPos(id);
    const leaf = c[s]?.[b];
    if (leaf && own(leaf, key)) return leaf[key];
  }
  const flat = state?.pending;
  return flat && own(flat, key) ? flat[key] : undefined;
}

/** Every lock of one store, in either home. */
export function forEachLock(state: any, store: string, fn: (key: string, entry: PendingEntry) => void): void {
  const c = state?.[SHARD_PENDING_KEY]?.[store];
  if (c) for (const leaf of leavesOf<PendingEntry>(c)) for (const k in leaf) fn(k, leaf[k]!);
  const flat = state?.pending as Record<string, PendingEntry> | undefined;
  if (flat) {
    const prefix = `${store}:`;
    for (const k in flat) if (k.startsWith(prefix)) fn(k, flat[k]!);
  }
}

/** Set a lock of a large store on a draft state; with undefined, delete a lock of any store. */
export function setLock(draftState: any, store: string, id: string, key: string, entry: PendingEntry | undefined): void {
  if (entry === undefined) {
    // Cleared from whichever home holds it, creating neither.
    const [s, b] = shardPos(id);
    const leaf = draftState[SHARD_PENDING_KEY]?.[store]?.[s]?.[b];
    if (leaf && own(leaf, key)) delete leaf[key];
    const flat = draftState.pending;
    if (flat && own(flat, key)) delete flat[key];
    return;
  }
  const sp = (draftState[SHARD_PENDING_KEY] ??= {});
  const c = (sp[store] ??= emptySharded());
  const [s, b] = shardPos(id);
  const shard = (c[s] ??= {});
  if (shard[b]) shard[b][key] = entry;
  else shard[b] = { [key]: entry };
}

/**
 * Lock entries that differ between two shardPending values (added or
 * replaced: key → next entry; removed: key → undefined), by bucket identity.
 */
export function diffShardLocks(
  prev: Record<string, Sharded<PendingEntry>> | undefined,
  next: Record<string, Sharded<PendingEntry>> | undefined,
  onLock: (store: string, key: string, before: PendingEntry | undefined, after: PendingEntry | undefined) => void,
): void {
  if (prev === next) return;
  const stores = new Set([...Object.keys(prev ?? {}), ...Object.keys(next ?? {})]);
  for (const store of stores) {
    diffRows(prev?.[store] ?? emptySharded(), next?.[store] ?? emptySharded(), (key, b, a) => onLock(store, key, b, a));
  }
}

/**
 * The registry's sharding as a short string, for replication peers to agree
 * on before reading each other's messages. "" when nothing is large.
 */
export function shardShapeSignature(largeKeys: readonly string[]): string {
  if (largeKeys.length === 0) return "";
  return `s1:${SHARD_COUNT}x${BUCKET_COUNT}:${[...largeKeys].sort().join(",")}`;
}
