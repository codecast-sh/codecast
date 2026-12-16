import type { PendingEntry } from "./types";

function fieldEchoesPending(
  field: string,
  incoming: unknown,
  pending: unknown,
  optionalClearFields?: ReadonlySet<string>,
): boolean {
  // A server may omit an optional field when it is clear, while an optimistic
  // write retains the local `null` spelling. For the fields the app declares
  // that way, both spellings are the same acknowledgement — without the
  // equivalence such a pending lock would never retire and would keep
  // re-asserting the clear. Every other field keeps strict null/undefined
  // semantics.
  if (incoming === pending) return true;
  if (optionalClearFields?.has(field) && incoming == null && pending == null) {
    return true;
  }
  // Array/object-valued protected fields (e.g. a row's label id list) arrive
  // from the server as fresh references on every push, so reference equality
  // alone would keep their pending lock alive forever and freeze the field.
  // Compare by value instead — pending fields are few and small, so the JSON
  // stringify here is far cheaper than the permanent override it prevents.
  if (
    incoming !== null && pending !== null &&
    typeof incoming === "object" && typeof pending === "object"
  ) {
    try {
      return sameShape(incoming, pending);
    } catch {
      return false;
    }
  }
  return false;
}

const SEEN_LIMIT = 8;

/**
 * The lock `entry` after it hid the server value `incoming`: the same entry
 * when that value is already its newest record, so a push that repeats itself
 * leaves the pending map untouched.
 */
export function lockSaw(entry: PendingEntry, incoming: unknown): PendingEntry {
  const seen = entry.seen ?? [];
  const v = incoming === undefined ? SEEN_ABSENT : incoming;
  if (seen.length > 0 && sameShape(seen[seen.length - 1], v)) return entry;
  return { ...entry, seen: [...seen.filter((x) => !sameShape(x, v)), v].slice(-SEEN_LIMIT) };
}

/**
 * How `seen` records a server row without the field. A lock's record goes
 * through JSON on its way to disk and to other windows, and JSON turns an
 * undefined inside an array into null, which is a value of its own: a
 * rollback that read it would write null where the server has no field (F35).
 */
export const SEEN_ABSENT = "\u0000absent";

/** A recorded server value as the row holds it: undefined for an absent field. */
export const seenValue = (v: unknown): unknown => (v === SEEN_ABSENT ? undefined : v);

/**
 * The pending map as an IndexedDB cache stores it. IndexedDB copies values by
 * structured clone, which keeps undefined inside an array, so an absent field
 * is stored as undefined there: a tab on an older build that shares the
 * database reads it as absent, where it would write the sentinel string into
 * the row. Same object when nothing changes. (JSON caches keep the sentinel.)
 */
export function pendingForStructuredClone<T extends Record<string, PendingEntry> | undefined>(pending: T): T {
  if (!pending) return pending;
  let out: Record<string, PendingEntry> | undefined;
  for (const [k, e] of Object.entries(pending)) {
    if (!e?.seen?.includes(SEEN_ABSENT)) continue;
    (out ??= { ...pending })[k] = { ...e, seen: e.seen.map(seenValue) };
  }
  return (out ?? pending) as T;
}

/** Deep value equality that ignores object key order: a server rebuilds an
 *  object in its own key order, and a lock on it must still retire. */
export function sameShape(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameShape(v, bb[i]));
  }
  const ka = Object.keys(a as object).filter((k) => (a as any)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as any)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameShape((a as any)[k], (b as any)[k]));
}

/**
 * Local-first sync: pending entries represent local mutations waiting for
 * server acknowledgment.  They never expire by time — they clear only when
 * the server confirms the change.
 *
 *   exclude — record was deleted locally; block server from re-adding it.
 *             Clears when the server stops sending the record.
 *   include — record was added locally; keep it even if server doesn't
 *             send it yet.  Clears when the server starts sending it.
 *   field   — field was changed locally; override server value.
 *             Clears when the server value matches the local value.
 */

// Whether two records are equal across all SCALAR fields (string / number /
// boolean / null / undefined). This is the version key for identity reuse (see
// the call site): reuse the prev object only when nothing the UI renders has
// changed.
//
// Why scalars only: live queries resend nested objects/arrays as fresh
// references on every push, so comparing them by reference would force endless
// churn, and a deep compare is too costly on this hot path. We skip them and
// rely on updated_at (itself a scalar, compared here) bumping on real content
// edits to cover the nested case. ignoreFields opts a known per-push-churning
// scalar out of the comparison — a perf escape hatch whose mistakes cost an
// extra render, never a dropped update.
//
// This replaced an updated_at-only check, which silently dropped changes to any
// field the server derives independently of updated_at — pinning a row in the
// wrong place until an unrelated edit bumped updated_at.
function scalarFieldsEqual(a: any, b: any, ignoreFields?: Set<string>, deepFields?: Set<string>): boolean {
  if (a === b) return true;
  const equalField = (k: string): boolean => {
    if (ignoreFields?.has(k)) return true;
    const av = a[k];
    const bv = b[k];
    if (deepFields?.has(k)) {
      // A joined/derived object the server recomputes without touching any
      // scalar on the row: compare by content, or the change is swallowed.
      return av === bv || JSON.stringify(av) === JSON.stringify(bv);
    }
    // null is a scalar for our purposes; only non-null objects/arrays are skipped.
    const aScalar = av === null || typeof av !== "object";
    const bScalar = bv === null || typeof bv !== "object";
    // A field crossing between scalar and object (null → {…}, {…} → undefined)
    // is a real change, not nested churn: the anchor space's `anchor` going
    // from null to a row is exactly what flips onboarding to the real page.
    return aScalar === bScalar && (!aScalar || av === bv);
  };
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  let sameKeys = aKeys.length === bKeys.length;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (k !== bKeys[i]) sameKeys = false;
    if (!equalField(k)) return false;
  }
  if (sameKeys) return true;
  const aKeySet = new Set(aKeys);
  for (const k of bKeys) {
    if (!aKeySet.has(k) && !equalField(k)) return false;
  }
  return true;
}

function versionOf(row: unknown): unknown {
  if (!row || typeof row !== "object") return undefined;
  const r = row as any;
  return r.updated_at !== undefined ? r.updated_at : r.updatedAt;
}

// Whether an incoming value retires a lock as the echo of its write: the same
// value. Never for a lock whose write has not gone out (`behind`, F30), nor
// for a host's mirror of a follower's write: an equal value cannot tell that
// write's echo from an older write's, and the follower's acknowledgement or
// refusal is the proof that settles it (F32), as a dead follower's is settled
// by the reload sweep. A window's own sent write keeps the value echo: a
// server need not move a row's version for every write.
function echoRetires(entry: PendingEntry, field: string, value: unknown, _row: unknown, optionalClearFields?: ReadonlySet<string>): boolean {
  if (entry.behind || entry.mirror) return false;
  return fieldEchoesPending(field, value, entry.value, optionalClearFields);
}

// Whether a landed lock yields to this incoming row (PendingEntry.landed).
// With the version its write produced, only to a row at or after it; without
// one, to any row not older than the one shown.
function landedYields(entry: PendingEntry, incoming: unknown, shown?: unknown): boolean {
  if (!entry.landed) return false;
  if (entry.landedAt !== undefined) {
    const v = versionOf(incoming);
    return v !== undefined && typeof v === typeof entry.landedAt && (v as any) >= (entry.landedAt as any);
  }
  return !olderVersion(incoming, shown);
}

// A row older than the one shown: both carry a version stamp and the
// incoming one is behind. Such a push cannot be the server's word on a write
// that already landed.
function olderVersion(incoming: unknown, shown: unknown): boolean {
  if (!incoming || !shown) return false;
  for (const f of ["updated_at", "updatedAt"]) {
    const a = (incoming as any)[f], b = (shown as any)[f];
    if (a !== undefined && b !== undefined) return typeof a === typeof b && a < b;
  }
  return false;
}

export function applySyncTable<T extends { _id: string }>(
  tableName: string,
  incoming: T[],
  pending: Record<string, PendingEntry>,
  prev?: Record<string, T>,
  opts?: {
    isDelta?: boolean;
    ignoreFields?: string[];
    deepFields?: string[];
    preserveFields?: string[];
    pruneAbsentScope?: (record: T) => boolean;
    optionalClearFields?: ReadonlySet<string>;
    // A row this push carries lifts its own exclude tombstone, whatever planted
    // it: the server listing a row means the viewer may read it again (a room
    // rejoined after a local leave). The row then lands through the ordinary
    // merge, field locks included. Without it a delta table's tombstone never
    // clears, since absence there is not deletion.
    incomingLiftsExcludes?: boolean;
  },
): { table: Record<string, T>; pending: Record<string, PendingEntry> } {
  // Copy-on-write: most pushes change no pending entry (heartbeat re-sends,
  // overlay top-ups), and an always-fresh pending object woke every subscriber
  // of `pending` and re-persisted the map to IDB on each ~1s push.
  // The original ref is returned untouched unless something actually mutates.
  let newPending = pending;
  let pendingMutated = false;
  const mutPending = (): Record<string, PendingEntry> => {
    if (!pendingMutated) { newPending = { ...pending }; pendingMutated = true; }
    return newPending;
  };
  const table: Record<string, T> = {};
  const incomingMap = new Map(incoming.map(r => [r._id, r]));
  const incomingIds = new Set(incomingMap.keys());
  const prefix = `${tableName}:`;
  const isDelta = !!opts?.isDelta;
  const ignoreFields = opts?.ignoreFields ? new Set(opts.ignoreFields) : undefined;
  const deepFields = opts?.deepFields ? new Set(opts.deepFields) : undefined;
  const preserveFields = opts?.preserveFields;
  const pruneAbsentScope = opts?.pruneAbsentScope;
  const optionalClearFields = opts?.optionalClearFields;
  const incomingLiftsExcludes = !!opts?.incomingLiftsExcludes;

  // ONE pass over pending, partitioned into O(1)-consumable shapes. The naive
  // shape rebuilt Object.entries(newPending) and string-scanned the WHOLE
  // pending map for EVERY incoming row — O(incoming × pending). Exclude
  // tombstones never clear for delta tables (absence ≠ deletion), so pending
  // grows with every removal and that product turns quadratic: a measured
  // 1,832-entry pending map made each ~1s 152-row push do ~280k startsWith
  // checks (~100ms), which alone pinned the main thread.
  const excludeIds = new Set<string>();
  const includeIds: string[] = [];
  let fieldsByRecord: Map<string, Array<{ key: string; field: string; entry: PendingEntry }>> | null = null;
  for (const [key, entry] of Object.entries(newPending)) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    // Ids may carry colons (a room key is "dm:a:b"); field names never do. So
    // an exclude or include names the whole rest, and a field lock splits at
    // its LAST colon.
    if (entry.type === "exclude") {
      if (incomingLiftsExcludes && incomingMap.has(rest)) { delete mutPending()[key]; continue; }
      // A prune's exclude yields only to a later complete answer for the same
      // scope that carries the row: the same kind of word that planted it, and
      // newer. A plain overlay may be stale and must not resurrect a deletion.
      const back = pruneAbsentScope && entry.pruned ? incomingMap.get(rest) : undefined;
      if (back && pruneAbsentScope!(back)) { delete mutPending()[key]; continue; }
      // The server's row for a record a pending delete hides, by any path (delta, full table, append): kept on the
      // delete's lock, so a refusal puts back the newest server row this window received (RC37 stream 300081: a
      // delta push of done=true while the delete was pending, then a refused delete restored done=false).
      const seenRow = incomingMap.get(rest);
      if (seenRow && typeof seenRow === "object") {
        const saw = lockSaw(entry, seenRow);
        if (saw !== entry) mutPending()[key] = saw;
      }
      excludeIds.add(rest);
    }
    else if (entry.type === "include") includeIds.push(rest);
    else if (entry.type === "field") {
      const colon = rest.lastIndexOf(":");
      if (colon === -1) continue;
      const id = rest.slice(0, colon);
      if (!fieldsByRecord) fieldsByRecord = new Map();
      let arr = fieldsByRecord.get(id);
      if (!arr) fieldsByRecord.set(id, (arr = []));
      arr.push({ key, field: rest.slice(colon + 1), entry });
    }
  }

  // Ids with ANY local pending state — never prune these (an optimistic write
  // must not be discarded because a full fetch raced it).
  let pendingIds: Set<string> | null = null;
  if (pruneAbsentScope) {
    pendingIds = new Set(excludeIds);
    for (const id of includeIds) if (!newPending[prefix + id]?.landed) pendingIds.add(id);
    // A mirror of another window's write the server has answered (landed)
    // protects the value, not the row: a complete answer without the row is
    // the server's word (F20b). Unanswered, it protects like any lock: the
    // answer may be older than the write (F25).
    if (fieldsByRecord) for (const [id, locks] of fieldsByRecord) if (locks.some((l) => !l.entry.mirror || !l.entry.landed)) pendingIds.add(id);
  }

  // Confirmed excludes — server no longer sends the record.
  // In delta mode the incoming set is partial by definition, so an absent
  // record means "unchanged", not "deleted". Skip the exclude-clearing
  // pass; soft-deletes still arrive as updated rows.
  if (!isDelta) {
    for (const id of excludeIds) {
      if (!incomingIds.has(id)) {
        delete mutPending()[prefix + id];
        excludeIds.delete(id);
      }
    }
  }

  const applyFieldOverrides = (record: T, prevRecord?: T): T => {
    const overrides = fieldsByRecord?.get(record._id);
    if (!overrides) return record;
    let merged = record;
    for (const { key, field, entry } of overrides) {
      if (landedYields(entry, record, prevRecord) || echoRetires(entry, field, (record as any)[field], record, optionalClearFields)) {
        delete mutPending()[key];
      } else {
        const saw = lockSaw(entry, (record as any)[field]);
        if (saw !== entry) mutPending()[key] = saw;
        if (merged === record) merged = { ...record };
        (merged as any)[field] = entry.value;
      }
    }
    return merged;
  };

  const reconcileRecord = (incomingRecord: T, prevRecord: T | undefined): T => {
    let merged = applyFieldOverrides(incomingRecord, prevRecord);
    if (merged === prevRecord) return merged;
    if (preserveFields && prevRecord) {
      // Overlay-owned fields (e.g. heartbeat liveness) arrive on a separate
      // channel; the base payload carries null for them. Fill the gap from
      // prev's (overlay-set) value so the base sync doesn't clobber the
      // overlay between its ticks. A REAL incoming value still applies, so
      // this only fills nulls. Then reuse prev's identity if only overlay
      // fields would have differed.
      //
      // A preserved field CAN be non-scalar (e.g. a carried comment list),
      // which scalarFieldsEqual skips — so a row whose only change is a
      // carried fresh array must not reuse prev, or the update is silently
      // dropped. Content-compare carried preserved values to decide; when
      // equal, the fresh-but-identical array also must not break identity
      // reuse.
      let preservedEqual = true;
      for (const f of preserveFields) {
        const mv = (merged as any)[f];
        const pv = (prevRecord as any)[f];
        if (mv == null && pv != null) {
          if (merged === incomingRecord) merged = { ...incomingRecord };
          (merged as any)[f] = pv;
        } else if (mv !== pv && JSON.stringify(mv) !== JSON.stringify(pv)) {
          preservedEqual = false;
        }
      }
      return (
        preservedEqual && scalarFieldsEqual(prevRecord, merged, ignoreFields, deepFields)
          ? prevRecord
          : merged
      );
    } else {
      // Preserve the previous object identity when nothing the UI renders has
      // changed. Live queries resend the ENTIRE result set as fresh objects
      // on any change, so without this one updated row churns the identity of
      // every other row and defeats React.memo for all of them (e.g. every
      // list card re-rendering on every row's heartbeat).
      // scalarFieldsEqual is the version key — it covers every scalar field,
      // so a change the server derives independently of updated_at can't be
      // swallowed. Skip the reuse when a pending field override produced a
      // fresh object (merged !== incomingRecord) so local-first values stick.
      return (
        merged === incomingRecord &&
        prevRecord &&
        scalarFieldsEqual(prevRecord, incomingRecord, ignoreFields, deepFields)
          ? prevRecord
          : merged
      );
    }
  };

  if (isDelta && prev && !pruneAbsentScope) {
    let deltaTable = prev;
    const writable = () => {
      if (deltaTable === prev) deltaTable = { ...prev };
      return deltaTable;
    };
    for (const id of excludeIds) {
      if (Object.hasOwn(prev, id)) delete writable()[id];
    }
    const visited = new Set<string>();
    for (const record of incoming) {
      const id = record._id;
      if (excludeIds.has(id) || visited.has(id)) continue;
      visited.add(id);
      const previous = prev[id];
      const next = previous
        ? reconcileRecord(incomingMap.get(id)!, previous)
        : applyFieldOverrides(record);
      if (next !== previous) writable()[id] = next;
    }
    for (const id of includeIds) {
      if (incomingIds.has(id)) delete mutPending()[prefix + id];
    }
    return { table: deltaTable, pending: newPending };
  }

  // Snapshot mode: walk prev first to preserve ordering, then copy any
  // incoming-only records at the tail. Records absent from incoming are
  // dropped (server is authoritative).
  //
  // Delta mode: keep ALL prev rows; overlay incoming. Absence != deletion.
  if (prev) {
    for (const id of Object.keys(prev)) {
      if (excludeIds.has(id)) continue;
      const incomingRecord = incomingMap.get(id);
      if (incomingRecord) {
        table[id] = reconcileRecord(incomingRecord, prev[id]);
      } else if (isDelta) {
        // Scoped authoritative prune: when the caller certifies `incoming` is the
        // COMPLETE server set for a scope, an in-scope record absent from it is a
        // server-side deletion. Plant an exclude — the store's deletion contract,
        // and what authorizes the IDB diff to remove the row durably (a bare
        // store-shrink is ignored there, and hydration would resurrect the row).
        // Out-of-scope records and records with pending local state keep the
        // normal delta behavior.
        if (pruneAbsentScope && pruneAbsentScope(prev[id]) && !pendingIds!.has(id)) {
          mutPending()[`${tableName}:${id}`] = { type: "exclude", ts: Date.now(), pruned: true };
          continue;
        }
        table[id] = prev[id];
      }
    }
  }

  // Append records new in incoming (not previously seen) at the end
  for (const record of incoming) {
    if (excludeIds.has(record._id)) continue;
    if (table[record._id]) continue;
    table[record._id] = applyFieldOverrides(record);
  }

  // Include entries — locally-added records the server hasn't acknowledged.
  // A batch that carries the record acknowledges it, delta or not; a delta
  // batch that omits it says nothing, so the include stays. A landed create
  // is on the server already: a complete answer without it (a snapshot, or a
  // scoped prune covering it) means the server deleted it since.
  for (const id of includeIds) {
    if (incomingIds.has(id)) {
      delete mutPending()[prefix + id];
    } else if (newPending[prefix + id]?.landed && prev?.[id] && (!isDelta || (pruneAbsentScope && pruneAbsentScope(prev[id])))) {
      delete mutPending()[prefix + id];
      delete table[id];
    } else if (prev?.[id] && !table[id]) {
      table[id] = prev[id];
    }
  }

  // An answered mirror goes with its row: left on a row this answer removed,
  // it would wait for an echo that cannot come. An unanswered one stays, as
  // every lock does: if the row comes back, its value still stands until the
  // follower's write is acknowledged or refused (F25), and a refusal releases
  // it whether or not the row is here (F21).
  if (fieldsByRecord) {
    for (const [id, locks] of fieldsByRecord) {
      if (table[id] !== undefined) continue;
      for (const { key, entry } of locks) if (entry.mirror && entry.landed && newPending[key] === entry) delete mutPending()[key];
    }
  }

  // Whole-collection identity reuse: when every row kept its previous identity
  // and no row was added or dropped, hand back the previous collection object.
  // A no-op push then short-circuits everything downstream — no store commit,
  // no subscriber wake, no IDB re-put of the collection.
  if (prev) {
    const tableKeys = Object.keys(table);
    if (tableKeys.length === Object.keys(prev).length) {
      let same = true;
      for (const k of tableKeys) {
        if (table[k] !== prev[k]) { same = false; break; }
      }
      if (same) return { table: prev, pending: newPending };
    }
  }
  return { table, pending: newPending };
}

/**
 * Apply pending protection to a single-record sync (e.g. syncRecord).
 * Returns the protected record and updated pending state.
 */
/**
 * Pending protection for a PARTIAL patch (a merge patch that names only the
 * fields it changes, plus `unset` for removed ones). Unlike applySyncRecord,
 * which treats a missing key as the server's value, this visits ONLY the locks
 * for fields the patch or unset names: a lock on a field the patch omits is
 * re-asserted untouched (a local clear is recorded as a lock with value
 * undefined, and `undefined === undefined` would otherwise retire it before the
 * clear has landed). A field in `unset` is the server saying "absent": it
 * echoes an undefined-valued lock (and a null-valued one for optionalClear
 * fields), retiring it; otherwise the lock wins and the unset is dropped.
 */
export function applySyncPatch(
  tableName: string,
  id: string,
  patch: Record<string, any>,
  unset: readonly string[],
  pending: Record<string, PendingEntry>,
  optionalClearFields?: ReadonlySet<string>,
  /** The row shown now: a landed lock does not yield to a patch older than it. */
  shown?: Record<string, any>,
): { fields: Record<string, any>; unset: string[]; pending: Record<string, PendingEntry> } {
  let newPending = pending;
  const excludeKey = `${tableName}:${id}`;
  if (newPending[excludeKey]?.type === "exclude") {
    return { fields: patch, unset: [...unset], pending: newPending };
  }
  const fields: Record<string, any> = { ...patch };
  const keptUnset: string[] = [];
  const prefix = `${tableName}:${id}:`;
  const consider = (field: string, incoming: unknown, isUnset: boolean): boolean => {
    const key = prefix + field;
    const entry = newPending[key];
    if (!entry || entry.type !== "field") return true;
    if (landedYields(entry, patch, shown) || echoRetires(entry, field, incoming, patch, optionalClearFields)) {
      if (newPending === pending) newPending = { ...pending };
      delete newPending[key];
      return true;
    }
    // Lock wins: the local value stays, the server's write for this field is
    // ignored until it echoes.
    const saw = lockSaw(entry, incoming);
    if (saw !== entry) {
      if (newPending === pending) newPending = { ...pending };
      newPending[key] = saw;
    }
    if (isUnset) return false;
    fields[field] = entry.value;
    return true;
  };
  for (const field of Object.keys(patch)) consider(field, patch[field], false);
  for (const field of unset) {
    if (field in fields) continue;
    if (consider(field, undefined, true)) keptUnset.push(field);
  }
  return { fields, unset: keptUnset, pending: newPending };
}

export function applySyncRecord(
  tableName: string,
  id: string,
  incoming: Record<string, any>,
  pending: Record<string, PendingEntry>,
  optionalClearFields?: ReadonlySet<string>,
  /** The row shown now: a landed lock does not yield to a record older than it. */
  shown?: Record<string, any>,
): { record: Record<string, any>; pending: Record<string, PendingEntry> } {
  const newPending = { ...pending };

  const excludeKey = `${tableName}:${id}`;
  const exclude = newPending[excludeKey];
  if (exclude?.type === "exclude") {
    // The server's whole row while a pending delete hides it: kept on the delete's lock, so a refusal puts back
    // what the server showed, never the row the delete captured (RC37 stream 300081: a push of done=true arrived
    // while the delete was pending, and the refused delete's rollback restored the older done=false).
    if (incoming && typeof incoming === "object") newPending[excludeKey] = lockSaw(exclude, incoming);
    return { record: incoming, pending: newPending };
  }

  let merged = incoming;
  const fieldPrefix = `${tableName}:${id}:`;
  for (const [key, entry] of Object.entries(newPending)) {
    if (entry.type !== "field" || !key.startsWith(fieldPrefix)) continue;
    const field = key.slice(fieldPrefix.length);
    if (landedYields(entry, incoming, shown) || echoRetires(entry, field, incoming[field], incoming, optionalClearFields)) {
      delete newPending[key];
    } else {
      newPending[key] = lockSaw(entry, incoming[field]);
      if (merged === incoming) merged = { ...incoming };
      merged[field] = entry.value;
    }
  }

  return { record: merged, pending: newPending };
}

/**
 * A local-first list or singleton holds what an action locked over a server
 * push, the way a collection row does, and retires each lock the push echoes:
 * a list row's fields (table:<row id>:field) and its membership, a
 * singleton's fields (table::field).
 *
 * Membership bridges the gap between what is on screen (`local`, the local
 * intent) and what the server lists: an include keeps a row the server has not
 * listed yet, at its local position; an exclude keeps out a row it still
 * lists. Each retires when the server agrees, when the server lists a row
 * whose `altKey` carries the include's id (a stub's server copy), or when the
 * screen no longer wants it (a local sync() removed the included row or put
 * the excluded one back). Returns the inputs untouched when nothing is locked.
 */
export function applyShapeLocks(
  tableName: string,
  kind: "list" | "singleton",
  incoming: any,
  pending: Record<string, PendingEntry>,
  local: any,
  opts?: { rowKey?: string; altKey?: string; optionalClearFields?: ReadonlySet<string> },
): { value: any; pending: Record<string, PendingEntry> } {
  const prefix = `${tableName}:`;
  if (!incoming || typeof incoming !== "object" || !Object.keys(pending).some((k) => k.startsWith(prefix))) {
    return { value: incoming, pending };
  }
  const optionalClearFields = opts?.optionalClearFields;
  if (kind === "singleton") {
    if (Array.isArray(incoming)) return { value: incoming, pending };
    const merged = applySyncRecord(tableName, "", incoming, pending, optionalClearFields);
    return { value: merged.record, pending: sameEntries(merged.pending, pending) ? pending : merged.pending };
  }
  if (!Array.isArray(incoming)) return { value: incoming, pending };
  const rowKey = opts?.rowKey ?? "_id";
  const altKey = opts?.altKey;
  const onScreen: any[] = Array.isArray(local) ? local : [];
  const onScreenAt = (id: string) => onScreen.findIndex((r: any) => r?.[rowKey] === id);
  let next: Record<string, PendingEntry> = { ...pending };
  const listed = new Set<string>();
  for (const r of incoming) {
    if (typeof r?.[rowKey] === "string") listed.add(r[rowKey]);
    if (altKey && typeof r?.[altKey] === "string") listed.add(r[altKey]);
  }
  const kept: any[] = [];
  for (const row of incoming) {
    const id = row?.[rowKey];
    if (typeof id !== "string") { kept.push(row); continue; }
    const key = `${tableName}:${id}`;
    if (next[key]?.type === "exclude") {
      if (onScreenAt(id) === -1) continue;
      delete next[key];
    } else if (next[key]?.type === "include") {
      delete next[key];
    }
    const merged = applySyncRecord(tableName, id, row, next, optionalClearFields);
    next = merged.pending;
    kept.push(merged.record);
  }
  for (const [key, entry] of Object.entries(next)) {
    if (!key.startsWith(prefix) || (entry?.type !== "include" && entry?.type !== "exclude")) continue;
    const id = key.slice(prefix.length);
    if (entry.type === "exclude") {
      if (!listed.has(id)) delete next[key];
      continue;
    }
    const at = onScreenAt(id);
    if (listed.has(id) || at === -1) delete next[key];
    else kept.splice(Math.min(at, kept.length), 0, onScreen[at]);
  }
  return { value: kept, pending: sameEntries(next, pending) ? pending : next };
}

function sameEntries(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && a[k] === b[k]);
}

// Lock ids: unique within this page (counter) and across reloads and windows
// (random prefix), since planted locks persist and replicate.
const LOCK_ID_PREFIX = Math.random().toString(36).slice(2, 10);
let lockIdCounter = 0;
export function newLockId(): string {
  lockIdCounter += 1;
  return `${LOCK_ID_PREFIX}.${lockIdCounter.toString(36)}`;
}

/**
 * Whether `entry` is the very lock `planted` describes. Locks that carry an
 * id compare by it; older locks (persisted before ids, or planted outside the
 * middleware) fall back to type, ts and value.
 */
export function sameLock(
  entry: PendingEntry | undefined,
  planted: { type?: PendingEntry["type"]; membership?: "include" | "exclude"; ts?: number; value?: unknown; lock?: string },
): boolean {
  if (!entry) return false;
  if (entry.lock !== undefined || planted.lock !== undefined) return entry.lock === planted.lock;
  const type = planted.membership ?? planted.type ?? "field";
  return entry.type === type && (entry.ts ?? 0) === (planted.ts ?? 0) && (type !== "field" || sameShape(entry.value, planted.value));
}

/**
 * The rollback base a field lock planted over `held` inherits (PendingEntry.base):
 * the newest server value it saw, else its own value when the server took it,
 * else its own base. Over no lock, the row's value. Undefined when unknown (a
 * lock from a build that recorded no base).
 */
export function baseFor(held: PendingEntry | undefined, rowHas: boolean, rowValue: unknown): unknown {
  if (!held || held.type !== "field") return rowHas && rowValue !== undefined ? rowValue : SEEN_ABSENT;
  if (held.seen && held.seen.length > 0) return held.seen[held.seen.length - 1];
  if (held.landed || held.ack !== undefined) return held.value === undefined ? SEEN_ABSENT : held.value;
  return held.base;
}
