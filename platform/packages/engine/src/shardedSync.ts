import { applySyncTable } from "./syncProtocol";
import { SHARD_KEYS, isSharded, leavesOf, shardPos, shardedEditor, type Leaf, type Sharded } from "./shards";
import type { PendingEntry } from "./types";

type SyncTableOpts = NonNullable<Parameters<typeof applySyncTable>[4]>;

const EMPTY: Readonly<Record<string, any>> = Object.freeze({});

/**
 * applySyncTable for a sharded collection: the same protocol run bucket by
 * bucket, each with its own rows and its own lock bucket (the protocol is
 * per id, so the result is the one the flat call would give). A delta push
 * visits the buckets it carries rows for, plus lock buckets holding an
 * exclude whose row is still present (a delta push deletes those); a
 * snapshot or a scoped prune visits every bucket. Unchanged buckets keep
 * their identity; `table` and `pending` are the inputs when nothing changed.
 */
export function applySyncTableSharded<T extends { _id: string }>(
  tableName: string,
  incoming: T[],
  pending: Sharded<PendingEntry> | undefined,
  prev: Sharded<T>,
  opts?: SyncTableOpts,
): { table: Sharded<T>; pending: Sharded<PendingEntry> | undefined; changed: Array<[string, string]> } {
  const byLeaf = new Map<string, T[]>();
  for (const row of incoming) {
    const [s, b] = shardPos(String(row._id));
    const k = s + "\u0000" + b;
    const list = byLeaf.get(k);
    if (list) list.push(row);
    else byLeaf.set(k, [row]);
  }
  const work = new Set(byLeaf.keys());
  const full = !opts?.isDelta || !!opts?.pruneAbsentScope;
  const visitAll = (c: Sharded<any> | undefined) => {
    if (!c) return;
    for (const s of SHARD_KEYS) for (const b in c[s] ?? {}) work.add(s + "\u0000" + b);
  };
  if (full) {
    visitAll(prev);
    visitAll(pending);
  } else if (pending) {
    // Only buckets holding an exclude can need a visit: their excludes are
    // looked up per bucket (cached by bucket identity), never by walking
    // every field lock on each push.
    const prefix = `${tableName}:`;
    for (const s of SHARD_KEYS) {
      const shard = pending[s];
      if (!shard) continue;
      for (const b in shard) {
        const k = s + "\u0000" + b;
        if (work.has(k)) continue;
        const ids = excludedIds(shard[b]!, prefix);
        if (ids.length === 0) continue;
        const rows = prev[s]?.[b];
        if (rows && ids.some((id) => Object.prototype.hasOwnProperty.call(rows, id))) work.add(k);
      }
    }
  }
  const tableEd = shardedEditor<T>(prev);
  const pendEd = shardedEditor<PendingEntry>(pending);
  const changed: Array<[string, string]> = [];
  for (const k of work) {
    const [s, b] = k.split("\u0000") as [string, string];
    const prevLeaf = prev[s]?.[b];
    const pendLeaf = pending?.[s]?.[b];
    const r = applySyncTable(
      tableName,
      byLeaf.get(k) ?? [],
      (pendLeaf ?? EMPTY) as Record<string, PendingEntry>,
      (prevLeaf ?? EMPTY) as Record<string, T>,
      opts,
    );
    if (r.table !== (prevLeaf ?? EMPTY) && !(prevLeaf === undefined && isEmpty(r.table))) {
      tableEd.putLeaf(s, b, r.table as Leaf<T>);
      changed.push([s, b]);
    }
    if (r.pending !== (pendLeaf ?? EMPTY) && !(pendLeaf === undefined && isEmpty(r.pending))) {
      pendEd.putLeaf(s, b, r.pending as Leaf<PendingEntry>);
    }
  }
  return {
    table: tableEd.done(),
    pending: pendEd.changed() ? pendEd.done() : pending,
    changed,
  };
}

// The row ids a lock bucket excludes, cached by bucket identity (a bucket is
// copied on every change, so a cached answer never goes stale).
const excludeCache = new WeakMap<object, { prefix: string; ids: string[] }>();
const NONE: string[] = [];
function excludedIds(leaf: Leaf<PendingEntry>, prefix: string): string[] {
  const hit = excludeCache.get(leaf);
  if (hit && hit.prefix === prefix) return hit.ids;
  let ids = NONE;
  for (const key in leaf) {
    if (leaf[key]?.type === "exclude" && key.startsWith(prefix)) (ids === NONE ? (ids = []) : ids).push(key.slice(prefix.length));
  }
  excludeCache.set(leaf, { prefix, ids });
  return ids;
}

function isEmpty(o: object): boolean {
  for (const _ in o) return false;
  return true;
}

/** Whether a container holds no rows. */
export function isEmptySharded(c: unknown): boolean {
  if (!isSharded(c)) return false;
  for (const leaf of leavesOf(c)) if (!isEmpty(leaf)) return false;
  return true;
}
