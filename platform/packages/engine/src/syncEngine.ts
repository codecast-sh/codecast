import { current, isDraft, original } from "mutative";
import { noteServerRows } from "./serverRows";
import { applyShapeLocks, applySyncRecord, applySyncTable } from "./syncProtocol";
import { defaultIsServerId } from "./middleware";
import { rekeyUndoIds } from "./undoStack";
import { deriveRegistryMaps } from "./registry";
import { applySyncTableSharded } from "./shardedSync";
import { SHARD_PENDING_KEY, emptySharded, hasRow, isShardKey, normalizeSharded, rowOf, shardPos, shardedEditor, type Sharded } from "./shards";
import type { MergeSpec, PendingEntry, PlatformConfig, SyncOpts } from "./types";

/**
 * How one incoming value merges onto its local twin.
 *
 *   replace     — server wins outright.
 *   local_wins  — a local value beats the server echo (objects merge per key,
 *                 so a key only the server has still flows in).
 *   set_union   — union of both arrays.
 *   deep_merge  — server keys win, local keys survive where the server is silent.
 * A nested map applies one spec per field; a function is an app-supplied rule.
 */
export function applyMerge(local: any, server: any, spec: MergeSpec, initialized: boolean): any {
  if (typeof spec === "function") return spec(local, server, initialized);
  if (typeof spec === "string") {
    switch (spec) {
      case "replace": return server;
      case "local_wins":
        if (!initialized || local == null) return server;
        if (typeof local === "object" && typeof server === "object"
            && !Array.isArray(local) && !Array.isArray(server)) {
          return { ...server, ...local };
        }
        return local;
      case "set_union":
        return [...new Set([...(server ?? []), ...(local ?? [])])];
      case "deep_merge":
        if (local != null && server != null && typeof local === "object" && typeof server === "object"
            && !Array.isArray(local) && !Array.isArray(server)) {
          return { ...local, ...server };
        }
        return server ?? local;
      default: return server;
    }
  }
  const result = { ...server };
  for (const [key, fieldSpec] of Object.entries(spec as Record<string, MergeSpec>)) {
    result[key] = applyMerge(local?.[key], server?.[key], fieldSpec, initialized);
  }
  return result;
}

// Rename pending protection entries from oldId → newId so field overrides
// survive the stub-to-server-id transition. Scoped to ONE collection (field):
// pending keys are `<field>:<id>` (record) and `<field>:<id>:<name>` (field
// override). A blunt `:oldId` replace across all keys corrupts an unrelated
// collection that happens to key a row by the same id — e.g. a compose whose
// draft client id equals its optimistic thread stub id, where rekeying the
// thread would otherwise rewrite the `drafts:<clientId>` lock too.
export function rekeyPending(
  pending: Record<string, PendingEntry>,
  oldId: string,
  newId: string,
  field?: string,
): void {
  const recordKey = field ? `${field}:${oldId}` : null;
  const fieldPrefix = field ? `${field}:${oldId}:` : null;
  for (const key of Object.keys(pending)) {
    let newKey: string;
    if (field) {
      if (key === recordKey) newKey = `${field}:${newId}`;
      else if (key.startsWith(fieldPrefix!)) newKey = `${field}:${newId}:${key.slice(fieldPrefix!.length)}`;
      else continue;
    } else {
      newKey = key.replace(`:${oldId}`, `:${newId}`);
      if (newKey === key) continue;
    }
    pending[newKey] = pending[key];
    delete pending[key];
  }
}

export type SyncEngine = {
  /** Apply an incoming payload for one store key onto the draft. */
  syncTable: (draft: any, field: string, incoming: any, opts?: SyncOpts) => void;
  /** Apply one incoming record of a collection onto the draft. */
  syncRecord: (draft: any, field: string, id: string, record: any) => void;
  /**
   * Merge a small high-churn map (id → changed fields) onto a base collection's
   * existing rows, touching only changed fields so unchanged rows keep object
   * identity (React.memo holds). The base list owns the stable fields; the
   * overlay carries only the churny ones. Rows the base doesn't have yet are
   * skipped — an overlay never creates a row, it only annotates one.
   */
  syncOverlay: (draft: any, field: string, overlayById: Record<string, Record<string, any>>) => void;
};

/**
 * Build the sync recipes for one config. The store they write into must carry a
 * `pending` map — that is where the engine records which local writes are still
 * waiting for the server to agree.
 */
export function createSyncEngine(config: PlatformConfig): SyncEngine {
  const syncRegistry = config.syncRegistry ?? {};
  const isLarge = deriveRegistryMaps(config.registry ?? {}).isLarge;
  for (const [key, opts] of Object.entries(syncRegistry)) {
    if (isLarge(key) && opts.altKey) throw new Error(`[engine] "${key}" is large; altKey is not supported on a sharded collection`);
    if (isLarge(key) && opts.kind && opts.kind !== "collection") throw new Error(`[engine] "${key}" is large but syncs as ${opts.kind}`);
  }
  const isServerId = config.isServerId ?? defaultIsServerId;
  const optionalClearFields = config.optionalClearFields;
  const rekeyExtra = config.rekeyExtra;

  // Recipes decide on the BASE state (original(draft)) so a large table is
  // never crawled through the proxy. Several syncs in one draft would then
  // each start from the base and the last would undo the others' writes (a
  // retired lock coming back, an earlier push's rows dropped), so the values
  // a recipe wrote are kept per draft and read back by the next one.
  // A recipe that writes through the draft (syncRecord) marks the key dirty
  // instead: the next recipe reads current() of it, which copies only then.
  type Written = { pending?: any; tables: Map<string, any>; shardPending: Map<string, any>; dirty: Set<string>; owned: WeakSet<object> };
  const written = new WeakMap<object, Written>();
  const writes = (draft: any): Written => {
    let w = written.get(draft);
    if (!w) written.set(draft, (w = { tables: new Map(), shardPending: new Map(), dirty: new Set(), owned: new WeakSet() }));
    return w;
  };
  // Settles one key: a dirty key is read back through current() only when a
  // recipe asks for that key.
  const settle = (draft: any, w: Written, key: string) => {
    if (!w.dirty.has(key)) return;
    w.dirty.delete(key);
    if (key === "pending") {
      const p = draft.pending;
      w.pending = isDraft(p) ? current(p) : p;
    } else if (key.startsWith("shard:")) {
      const field = key.slice(6);
      const p = draft[SHARD_PENDING_KEY]?.[field];
      w.shardPending.set(field, isDraft(p) ? current(p) : p);
    } else {
      const t = draft[key];
      w.tables.set(key, isDraft(t) ? current(t) : t);
    }
  };
  const pendingOf = (draft: any, base: any) => {
    const w = written.get(draft);
    if (!w) return base.pending;
    settle(draft, w, "pending");
    return "pending" in w ? w.pending : base.pending;
  };
  const tableOf = (draft: any, base: any, field: string) => {
    const w = written.get(draft);
    if (!w) return base[field];
    settle(draft, w, field);
    return w.tables.has(field) ? w.tables.get(field) : base[field];
  };
  const shardPendingOf = (draft: any, base: any, field: string) => {
    const w = written.get(draft);
    if (!w) return base[SHARD_PENDING_KEY]?.[field];
    settle(draft, w, `shard:${field}`);
    return w.shardPending.has(field) ? w.shardPending.get(field) : base[SHARD_PENDING_KEY]?.[field];
  };
  // A value assigned into a draft reads back raw, not as a child draft: a
  // table a recipe just assigned, the caller's payload rows inside it, and
  // the base rows and buckets it shares. A recipe that edits in place goes
  // through this instead, which copies each such level once per draft and
  // writes the copy back to its parent, so nothing outside the draft is
  // ever written. Outside a draft the value is the caller's to mutate.
  const ownChild = (draft: any, parent: any, key: string): any => {
    const v = parent[key];
    if (v == null || typeof v !== "object" || !isDraft(draft) || isDraft(v)) return v;
    const w = writes(draft);
    if (w.owned.has(v)) return v;
    const copy = Array.isArray(v) ? [...v] : { ...v };
    w.owned.add(copy);
    parent[key] = copy;
    return copy;
  };
  // The writable row `id` of `field`, made writable down its path; undefined
  // when the row is absent.
  const ownRow = (draft: any, field: string, id: string): any => {
    if (!isLarge(field)) {
      const coll = ownChild(draft, draft, field);
      return coll && coll[id] !== undefined ? ownChild(draft, coll, id) : undefined;
    }
    if (rowOf(draft[field], id) === undefined) return undefined;
    // A row an unmigrated writer left at the container's top level is the
    // one rowOf reads (shards.ts): edit it there.
    if (!isShardKey(id) && Object.prototype.hasOwnProperty.call(draft[field], id)) return ownChild(draft, ownChild(draft, draft, field), id);
    const [sh, b] = shardPos(id);
    return ownChild(draft, ownChild(draft, ownChild(draft, ownChild(draft, draft, field), sh), b), id);
  };

  // A transform or extra may write anything: what it touched is read back
  // through current() by the next recipe.
  const dirtyAfterHooks = (draft: any, cfg: SyncOpts, field: string) => {
    if (!isDraft(draft) || (!cfg.transform && !cfg.extra)) return;
    const w = writes(draft);
    w.dirty.add(field);
    w.dirty.add("pending");
    w.dirty.add(`shard:${field}`);
    for (const k of Object.keys(cfg.extra ?? {})) w.dirty.add(k);
  };

  // What an action locked on a local-first list or singleton holds over the
  // push (applyShapeLocks); a retired lock leaves the pending map.
  function overlayShapeLocks(draft: any, field: string, value: any, kind: "list" | "singleton", cfg?: SyncOpts): any {
    const base: any = isDraft(draft) ? original(draft) : draft;
    const pending = pendingOf(draft, base) ?? {};
    // The list as the draft holds it now (lists are small; current() is cheap).
    const shown = draft[field];
    const local = isDraft(shown) ? current(shown) : shown;
    const out = applyShapeLocks(field, kind, value, pending, local, { rowKey: cfg?.rowKey, altKey: cfg?.altKey, optionalClearFields });
    if (out.pending !== pending) {
      draft.pending = out.pending;
      if (isDraft(draft)) writes(draft).pending = out.pending;
    }
    return out.value;
  }

  function syncTable(draft: any, field: string, incoming: any, opts?: SyncOpts): void {
    if (!incoming && incoming !== 0) return;
    const cfg: SyncOpts = syncRegistry[field] ? { ...syncRegistry[field], ...opts } : (opts || {});
    const kind = cfg.kind ?? "collection";

    if (kind === "scalar" || kind === "list") {
      if (cfg.normalize) incoming = cfg.normalize(incoming);
      if (kind === "list") incoming = overlayShapeLocks(draft, field, incoming, "list", cfg);
      // No-op re-pushes are common — a list-kind subscription re-emits on any
      // read-set change — and a wholesale assign registers as a change: every
      // subscriber wakes and the persistence layer re-puts the whole meta blob
      // to IDB. Bail when the payload is value-identical. Skipped when a
      // transform/extra is registered (those reconcile local pending state even
      // against an identical payload). These lists are small, so the JSON
      // compare is far cheaper than the wake + IDB put it avoids.
      if (!cfg.transform && !cfg.extra) {
        const current = draft[field];
        if (Object.is(current, incoming)) return;
        if (kind === "list" && Array.isArray(current) && Array.isArray(incoming) &&
            JSON.stringify(current) === JSON.stringify(incoming)) return;
      }
      draft[field] = incoming;
      if (cfg.transform) cfg.transform(draft, incoming, incoming, false);
      if (cfg.extra) Object.assign(draft, cfg.extra);
      dirtyAfterHooks(draft, cfg, field);
      return;
    }

    if (kind === "singleton") {
      if (cfg.normalize) incoming = cfg.normalize(incoming);
      // Before the no-op bail, so an echo retires its lock even when the push
      // changes nothing on screen.
      incoming = overlayShapeLocks(draft, field, incoming, "singleton");
      const local = draft[field];
      const initKey = `${field}Initialized`;
      const initialized = draft[initKey] ?? false;
      // Same no-op bail as list-kind above: a singleton re-pushes on every
      // heartbeat that touches its document, and each accepted push is a new
      // object identity that wakes every subscriber. `local &&` keeps the first
      // real write landing (and setting the init flag below) unconditionally.
      if (!cfg.transform && !cfg.merge && !cfg.extra &&
          local && incoming && JSON.stringify(local) === JSON.stringify(incoming)) {
        return;
      }
      const result = cfg.merge
        ? applyMerge(local, incoming, cfg.merge, initialized)
        : incoming;
      draft[field] = result;
      if (cfg.transform) cfg.transform(draft, result, incoming, initialized);
      if (initKey in draft) draft[initKey] = true;
      if (cfg.extra) Object.assign(draft, cfg.extra);
      dirtyAfterHooks(draft, cfg, field);
      return;
    }

    if (Array.isArray(incoming)) {
      const key = cfg.rowKey ?? "_id";
      noteServerRows(field, (incoming as any[]).map((r) => r?.[key]).filter((id): id is string => typeof id === "string"));
    }
    if (isLarge(field)) {
      syncShardedTable(draft, field, incoming, cfg);
      return;
    }

    // collection
    // A non-array here is a broken contract, not data: a field renamed out of
    // the registry while a stale feeder still pushes its old scalar shape, or
    // a server shape change inside a deploy window. Drop the push and keep the
    // cached rows — throwing here would unmount whatever boundary runs the
    // feeders, stopping every feeder rather than just the bad one.
    if (!Array.isArray(incoming)) {
      if (process.env.NODE_ENV !== "production") {
        console.error(`[sync] ${field}: collection push is not an array (${typeof incoming}); dropped`);
      }
      return;
    }
    // Read the previous collection and pending map from the BASE state, not
    // through the draft: applySyncTable walks every row of prev, and each read
    // through the mutative proxy allocates a child draft (a large collection
    // crawled every sync made this the top idle cost). The decision is made on
    // plain objects; only the final assignment touches the draft.
    const original_: any = isDraft(draft) ? original(draft) : draft;
    const basePending = pendingOf(draft, original_);
    const base: any = { [field]: tableOf(draft, original_, field), pending: basePending };
    const prevCollection = base[field] || {};
    let { table, pending } = applySyncTable(
      field, incoming, base.pending, prevCollection,
      (cfg.isDelta || cfg.ignoreFields || cfg.deepFields || cfg.preserveFields || cfg.pruneAbsentScope || cfg.incomingLiftsExcludes || optionalClearFields)
        ? {
            isDelta: cfg.isDelta,
            ignoreFields: cfg.ignoreFields,
            deepFields: cfg.deepFields,
            preserveFields: cfg.preserveFields,
            pruneAbsentScope: cfg.pruneAbsentScope,
            incomingLiftsExcludes: cfg.incomingLiftsExcludes,
            optionalClearFields,
          }
        : undefined,
    );

    if (cfg.altKey) {
      // applySyncTable hands back the BASE table/pending objects when a push
      // changed nothing. The rekey below mutates in place, so copy on first
      // write — never touch base state, and keep the untouched identity (no
      // subscriber wake) when no stub matched.
      const mutTable = () => { if (table === prevCollection) table = { ...table }; return table; };
      const mutPending = () => { if (pending === base.pending) pending = { ...pending }; return pending; };
      const incomingByAlt = new Map(
        (incoming as any[]).map((r: any) => [r[cfg.altKey!], r])
      );
      for (const [oldId, old] of Object.entries(prevCollection)) {
        if (isServerId(oldId)) continue;
        const match = incomingByAlt.get((old as any)[cfg.altKey!] || oldId);
        if (match) {
          // The app rekeys whatever else points at the stub id (open views,
          // drafts, child pointers) before the row itself moves.
          rekeyExtra?.(draft, oldId, match._id);
          rekeyPending(mutPending(), oldId, match._id, field);
          // Live undo entries name the stub too; follow it to the real id.
          rekeyUndoIds(oldId, match._id);
          // The server sent a row matching the stub's alt key — that IS the
          // acknowledgement the stub's `include` lock was waiting for. Clear
          // it; in delta mode applySyncTable never would (absence != deletion),
          // so it would otherwise linger forever, one dead lock per create.
          if (pending[`${field}:${match._id}`] !== undefined) {
            delete mutPending()[`${field}:${match._id}`];
          }
          if (oldId !== match._id && table[oldId]) {
            mutTable();
            if (!table[match._id]) {
              table[match._id] = { ...(table[oldId] as any), _id: match._id };
            } else if (cfg.preserveFields) {
              // applySyncTable can only preserve an overlay field when prev and
              // incoming share an id. An alt-key match is the stub→real case:
              // carry those same local-only fields across before discarding the
              // old row, or a reload-time rekey drops durable post-create intent.
              for (const pf of cfg.preserveFields) {
                if (
                  (table[match._id] as any)[pf] == null &&
                  (table[oldId] as any)[pf] != null
                ) {
                  table[match._id] = {
                    ...(table[match._id] as any),
                    [pf]: (table[oldId] as any)[pf],
                  };
                }
              }
            }
            delete table[oldId];
          }
          // Reapply field overrides that applySyncTable missed (it ran
          // before the pending entries were rekeyed to the new id). Row copy,
          // not in-place write: the row object may still be base state.
          const fp = `${field}:${match._id}:`;
          for (const [key, entry] of Object.entries(pending)) {
            if (entry.type !== "field" || !key.startsWith(fp)) continue;
            if (table[match._id]) {
              mutTable()[match._id] = { ...(table[match._id] as any), [key.slice(fp.length)]: entry.value };
            }
          }
        } else if (!table[oldId]) {
          mutTable()[oldId] = old as any;
        }
      }
    }

    if (cfg.keepSelected) {
      const selectedId = draft[cfg.keepSelected];
      if (selectedId && !table[selectedId] && prevCollection[selectedId]) {
        // table !== prevCollection here (prev has the row, table doesn't).
        table[selectedId] = prevCollection[selectedId];
      }
    }

    // No-op bail: same key set and every row is the same version. A version is
    // the row's timestamp when BOTH sides carry one (snake or camel — rows are
    // usually camelized on the way in, and a comparison of a field neither side
    // has would call every patched row unchanged and drop it), else identity —
    // applySyncTable hands back the previous row object whenever nothing changed.
    // The pending map must land even when the rows didn't: an echo that CLEARS
    // a local-first field protection changes pending, not the table.
    if (!cfg.altKey && !cfg.extra && !cfg.transform && !cfg.force && base.pending === pending) {
      if (prevCollection) {
        const newKeys = Object.keys(table);
        if (newKeys.length === Object.keys(prevCollection).length &&
            newKeys.every(k => sameVersion(prevCollection[k], table[k]))) {
          return;
        }
      }
    }

    // applySyncTable returns the PREVIOUS table/pending objects untouched when
    // a push changed nothing (whole-collection identity reuse) — skip the draft
    // writes so a no-op sync produces no commit at all.
    if (base[field] !== table) {
      draft[field] = table;
      // applySyncTable built this object for this push: editing it in place
      // later in the draft writes nothing anyone else holds.
      if (isDraft(draft)) { writes(draft).tables.set(field, table); writes(draft).owned.add(table); }
    }
    if (base.pending !== pending) {
      draft.pending = pending;
      if (isDraft(draft)) writes(draft).pending = pending;
    }
    if (cfg.transform) {
      const replaced = cfg.transform(draft, table, incoming, false, prevCollection);
      if (replaced && replaced !== table) draft[field] = replaced;
    }
    if (cfg.extra) Object.assign(draft, cfg.extra);
    dirtyAfterHooks(draft, cfg, field);
  }

  // syncTable for a large key (shards.ts): the same protocol bucket by bucket,
  // locks from state.shardPending[field].
  function syncShardedTable(draft: any, field: string, incoming: any, cfg: SyncOpts): void {
    if (!Array.isArray(incoming)) {
      if (process.env.NODE_ENV !== "production") {
        console.error(`[sync] ${field}: collection push is not an array (${typeof incoming}); dropped`);
      }
      return;
    }
    const base: any = isDraft(draft) ? original(draft) : draft;
    // What the draft holds for this key now (an earlier recipe's write, else
    // the base); a flat value there is resharded into prevCollection.
    const held = isDraft(draft) ? tableOf(draft, base, field) : base[field];
    const prevCollection: Sharded = normalizeSharded(held);
    const prevPending: Sharded<PendingEntry> | undefined = isDraft(draft) ? shardPendingOf(draft, base, field) : base[SHARD_PENDING_KEY]?.[field];
    let { table, pending, changed } = applySyncTableSharded(
      field, incoming, prevPending, prevCollection,
      (cfg.isDelta || cfg.ignoreFields || cfg.deepFields || cfg.preserveFields || cfg.pruneAbsentScope || optionalClearFields)
        ? {
            isDelta: cfg.isDelta,
            ignoreFields: cfg.ignoreFields,
            deepFields: cfg.deepFields,
            preserveFields: cfg.preserveFields,
            pruneAbsentScope: cfg.pruneAbsentScope,
            optionalClearFields,
          }
        : undefined,
    );
    if (cfg.keepSelected) {
      const selectedId = draft[cfg.keepSelected];
      if (selectedId && !hasRow(table, selectedId) && hasRow(prevCollection, selectedId)) {
        const ed = shardedEditor(table);
        ed.set(selectedId, rowOf(prevCollection, selectedId));
        table = ed.done();
        const [s, b] = shardPos(selectedId);
        changed = [...changed, [s, b]];
      }
    }
    // No-op bail, as on a flat key: judged against what the draft holds now,
    // so a second same-version push in one draft keeps the first (the same
    // as two sync() calls). Skipped only when the held value was flat and
    // has to land as a container.
    if (!cfg.extra && !cfg.transform && !cfg.force && prevPending === pending && held === prevCollection) {
      let same = true;
      for (const [s, b] of changed) {
        const before = prevCollection[s]?.[b] ?? {};
        const after = table[s]?.[b] ?? {};
        const keys = Object.keys(after);
        if (keys.length !== Object.keys(before).length || !keys.every((k) => sameVersion(before[k], after[k]))) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    if (base[field] !== table || prevCollection !== table) {
      draft[field] = table;
      if (isDraft(draft)) writes(draft).tables.set(field, table);
    }
    if (prevPending !== pending) {
      const w = isDraft(draft) ? writes(draft) : null;
      if (w && ![...w.dirty].some((k) => k.startsWith("shard:"))) {
        // Assigned at the root, from the base and what this draft's recipes
        // wrote: reading draft.shardPending would make a child draft, and a
        // finalize with a child draft walks every value assigned into the
        // draft (the whole table and every lock) looking for drafts inside.
        w.shardPending.set(field, pending);
        const next: Record<string, unknown> = { ...(base[SHARD_PENDING_KEY] ?? {}) };
        for (const [f, v] of w.shardPending) next[f] = v;
        draft[SHARD_PENDING_KEY] = next;
      } else {
        if (!draft[SHARD_PENDING_KEY]) draft[SHARD_PENDING_KEY] = {};
        draft[SHARD_PENDING_KEY][field] = pending;
        if (w) w.shardPending.set(field, pending);
      }
    }
    if (cfg.transform) cfg.transform(draft, table, incoming, false, prevCollection);
    if (cfg.extra) Object.assign(draft, cfg.extra);
    dirtyAfterHooks(draft, cfg, field);
  }

  function syncShardedRecord(draft: any, field: string, id: string, record: any): void {
    const [s, b] = shardPos(id);
    const leafPending = (draft[SHARD_PENDING_KEY]?.[field]?.[s]?.[b] ?? {}) as Record<string, PendingEntry>;
    const { record: protectedRecord, pending: newPending } =
      applySyncRecord(field, id, record, leafPending, optionalClearFields, rowOf(draft[field], id));
    if (Object.keys(newPending).length !== Object.keys(leafPending).length ||
        Object.keys(newPending).some((k) => newPending[k] !== leafPending[k])) {
      draft[SHARD_PENDING_KEY] ??= {};
      draft[SHARD_PENDING_KEY][field] ??= emptySharded();
      const locks = ownChild(draft, ownChild(draft, draft, SHARD_PENDING_KEY), field);
      locks[s] ??= {};
      ownChild(draft, locks, s)[b] = newPending;
    }
    if (newPending[`${field}:${id}`]?.type === "exclude") { noteShardedWrites(draft, field); return; }
    if (!draft[field]) draft[field] = emptySharded();
    const collection = draft[field];
    const existing = rowOf(collection, id);
    if (existing && protectedRecord) {
      const keys = Object.keys(protectedRecord);
      if (keys.length > 0 && keys.every(k => Object.is(existing[k], protectedRecord[k]))) { noteShardedWrites(draft, field); return; }
    }
    if (!existing) {
      const coll = ownChild(draft, draft, field);
      coll[s] ??= {};
      const shard = ownChild(draft, coll, s);
      if (shard[b]) ownChild(draft, shard, b)[id] = protectedRecord;
      else shard[b] = { [id]: protectedRecord };
    } else {
      let target: any = null;
      for (const key of Object.keys(protectedRecord)) {
        if (!Object.is(existing[key], protectedRecord[key])) {
          target ??= ownRow(draft, field, id);
          target[key] = protectedRecord[key];
        }
      }
    }
    noteShardedWrites(draft, field);
  }

  function noteShardedWrites(draft: any, field: string): void {
    if (!isDraft(draft)) return;
    const w = writes(draft);
    w.dirty.add(field);
    w.dirty.add(`shard:${field}`);
  }

  function sameVersion(prev: any, next: any): boolean {
    if (prev === next) return true;
    if (!prev || !next) return false;
    for (const f of ["updated_at", "updatedAt"]) {
      if (prev[f] !== undefined && next[f] !== undefined) return prev[f] === next[f];
    }
    return false;
  }

  function syncRecord(draft: any, field: string, id: string, record: any): void {
    if (isLarge(field)) {
      syncShardedRecord(draft, field, id, record);
      return;
    }
    // Apply pending protection: local-first field values win over server
    const { record: protectedRecord, pending: newPending } =
      applySyncRecord(field, id, record, draft.pending, optionalClearFields, draft[field]?.[id]);
    draft.pending = newPending;
    if (isDraft(draft)) {
      writes(draft).pending = newPending;
      writes(draft).dirty.add(field);
    }

    // Exclude pending — entire record blocked from sync
    const excludeKey = `${field}:${id}`;
    if (draft.pending[excludeKey]?.type === "exclude") return;

    const collection = draft[field];
    const existing = collection?.[id];

    // Bail out if every incoming property already matches — avoids creating
    // a new state reference, which would cascade through every subscriber that
    // reads this row.
    if (existing && protectedRecord) {
      const keys = Object.keys(protectedRecord);
      if (keys.length > 0 && keys.every(k => Object.is(existing[k], protectedRecord[k]))) {
        return;
      }
    }

    // Mutate draft in-place instead of replacing the collection object.
    // This ensures mutative only marks the changed subtree as dirty.
    if (!collection) {
      draft[field] = { [id]: protectedRecord };
    } else if (!existing) {
      ownChild(draft, draft, field)[id] = protectedRecord;
    } else {
      let target: any = null;
      for (const key of Object.keys(protectedRecord)) {
        if (!Object.is(existing[key], protectedRecord[key])) {
          target ??= ownRow(draft, field, id);
          target[key] = protectedRecord[key];
        }
      }
    }
  }

  function syncOverlay(
    draft: any,
    field: string,
    overlayById: Record<string, Record<string, any>>,
  ): void {
    const collection = draft[field];
    if (!collection) return;
    const large = isLarge(field);
    let wrote = false;
    for (const id in overlayById) {
      const row = large ? rowOf(collection, id) : collection[id];
      if (!row) continue;
      const fields = overlayById[id];
      let target: any = null;
      for (const key in fields) {
        if (!Object.is(row[key], fields[key])) {
          target ??= ownRow(draft, field, id);
          target[key] = fields[key];
          wrote = true;
        }
      }
    }
    if (wrote && isDraft(draft)) writes(draft).dirty.add(field);
  }

  return { syncTable, syncRecord, syncOverlay };
}
