// Codecast's binding of the @platform/engine sync protocol. The pending
// machinery (exclude / include / field locks, identity reuse, delta semantics,
// scoped pruning) lives in the engine; this module injects the one codecast
// specific: which fields treat a server-omitted value and a local null as the
// same acknowledgement. The exported surface is unchanged.
import {
  applySyncTable as engineApplySyncTable,
  applySyncRecord as engineApplySyncRecord,
  applySyncPatch as engineApplySyncPatch,
  applyShapeLocks as engineApplyShapeLocks,
  type PendingEntry,
} from "@platform/engine";

export type { PendingEntry } from "@platform/engine";

// Convex omits optional conversation inbox stamps when they are clear, while
// optimistic bridge transitions retain the local `null` spelling.  That is
// the same server acknowledgement for these fields only; all other fields
// keep strict null/undefined semantics.  inbox_stash_hidden is the stash's
// mode flag and clears the same way.  inbox_killed_at belongs here
// for the same reason as the rest: the /sessions restore gesture nulls it
// (an un-kill patch clears all three stamps), and the server acknowledges by
// dropping the field — without the equivalence that pending lock would never
// retire and would keep re-asserting the clear. inbox_snoozed_until clears
// the same way (defer, pin, rest and every hide null it; the server unsets
// it). The set is every stamp inboxVisibilityFields (convex inboxProjection.ts)
// spells `?? null`. The undo guard reads the same set (mutativeMiddleware's
// optionalClearFields), so a lock and an undo never disagree about a clear.
// The four pinned thread state fields clear the same way: a human's send
// takes the pin down as undefined, the panel's clear writes null, and the
// server echoes either spelling depending on the feed. Without the
// equivalence a send's lock outlived its echo and masked every pin the agent
// declared afterwards, so a finished session read as Working until a reload.
export const OPTIONAL_INBOX_TIMESTAMPS: ReadonlySet<string> = new Set([
  "inbox_dismissed_at",
  "inbox_stashed_at",
  "inbox_snoozed_until",
  "inbox_stash_hidden",
  "inbox_pinned_at",
  "inbox_killed_at",
  // A Close's marker: written by the close, cleared by its undo, unset by the server.
  "inbox_closed_at",
  "inbox_adopted_at",
  "thread_state",
  "thread_state_at",
  "thread_state_msg_count",
  "thread_state_status",
]);

/**
 * A whole conversation doc from the server, with each inbox stamp it left out
 * spelled as a clear. syncRecord merges field by field, so a stamp cleared on
 * the server (a restore on another device) would otherwise keep its old value
 * in the meta while the inbox row shows it clear.
 */
export function withClearedInboxStamps<T extends Record<string, unknown>>(doc: T): T {
  const missing = [...OPTIONAL_INBOX_TIMESTAMPS].filter((f) => !(f in doc));
  return missing.length ? { ...doc, ...Object.fromEntries(missing.map((f) => [f, null])) } : doc;
}

export function applySyncTable<T extends { _id: string }>(
  tableName: string,
  incoming: T[],
  pending: Record<string, PendingEntry>,
  prev?: Record<string, T>,
  opts?: {
    isDelta?: boolean;
    ignoreFields?: readonly string[];
    deepFields?: readonly string[];
    // Readonly on purpose: the sessions preserve list derives from the shared
    // INBOX_FACT_FIELDS `as const` tuple. The engine only iterates the list,
    // so the cast below is sound.
    preserveFields?: readonly string[];
    pruneAbsentScope?: (record: T) => boolean;
  },
): { table: Record<string, T>; pending: Record<string, PendingEntry> } {
  return engineApplySyncTable(tableName, incoming, pending, prev, {
    ...opts,
    ignoreFields: opts?.ignoreFields as string[] | undefined,
    deepFields: opts?.deepFields as string[] | undefined,
    preserveFields: opts?.preserveFields as string[] | undefined,
    optionalClearFields: OPTIONAL_INBOX_TIMESTAMPS,
  });
}

// WeakMap index over `pending` so `applySyncRecord` skips cloning the whole
// pending map (often 1,000+ entries) when no pending lock touches (table, id).
type PendingRecordIndex = {
  exact: Set<string>;
  multiColonByTable: Map<string, string[]>;
};
const pendingRecordIndexCache = new WeakMap<object, PendingRecordIndex>();

function pendingRecordIndex(pending: Record<string, PendingEntry>): PendingRecordIndex {
  let idx = pendingRecordIndexCache.get(pending);
  if (idx) return idx;
  const exact = new Set<string>();
  const multiColonByTable = new Map<string, string[]>();
  for (const key in pending) {
    if (!Object.hasOwn(pending, key)) continue;
    const entry = pending[key];
    if (!entry) continue;
    if (entry.type === "exclude") {
      exact.add(key);
      continue;
    }
    if (entry.type !== "field") continue;
    const first = key.indexOf(":");
    if (first <= 0) continue;
    const last = key.lastIndexOf(":");
    if (last <= first) continue;
    const mid = key.indexOf(":", first + 1);
    if (mid === last) {
      // Common `table:id:field` shape (no colon in id or field).
      exact.add(key.slice(0, last));
    } else {
      // Colon in id or field (e.g. `threadInbox:task:123:unread`).
      const table = key.slice(0, first);
      let list = multiColonByTable.get(table);
      if (!list) { list = []; multiColonByTable.set(table, list); }
      list.push(key);
    }
  }
  idx = { exact, multiColonByTable };
  pendingRecordIndexCache.set(pending, idx);
  return idx;
}

function hasPendingForRecord(
  pending: Record<string, PendingEntry>,
  tableName: string,
  id: string,
): boolean {
  const idx = pendingRecordIndex(pending);
  const target = `${tableName}:${id}`;
  if (idx.exact.has(target)) return true;
  const extra = idx.multiColonByTable.get(tableName);
  if (!extra) return false;
  const prefix = `${target}:`;
  for (let i = 0; i < extra.length; i++) {
    if (extra[i].startsWith(prefix)) return true;
  }
  return false;
}

export function applySyncRecord(
  tableName: string,
  id: string,
  incoming: Record<string, any>,
  pending: Record<string, PendingEntry>,
): { record: Record<string, any>; pending: Record<string, PendingEntry> } {
  if (!hasPendingForRecord(pending, tableName, id)) {
    return { record: incoming, pending };
  }
  return engineApplySyncRecord(tableName, id, incoming, pending, OPTIONAL_INBOX_TIMESTAMPS);
}

/** What an action locked on a local-first list or singleton, held over a
 *  push; same optional-clear rule. */
export function applyShapeLocks(
  tableName: string,
  kind: "list" | "singleton",
  incoming: any,
  pending: Record<string, PendingEntry>,
  local: any,
  keys?: { rowKey?: string; altKey?: string },
): { value: any; pending: Record<string, PendingEntry> } {
  return engineApplyShapeLocks(tableName, kind, incoming, pending, local, { ...keys, optionalClearFields: OPTIONAL_INBOX_TIMESTAMPS });
}

/** Partial-patch pending protection (sync-log cargo); same optional-clear rule. */
export function applySyncPatch(
  tableName: string,
  id: string,
  patch: Record<string, any>,
  unset: readonly string[],
  pending: Record<string, PendingEntry>,
): { fields: Record<string, any>; unset: string[]; pending: Record<string, PendingEntry> } {
  return engineApplySyncPatch(tableName, id, patch, unset, pending, OPTIONAL_INBOX_TIMESTAMPS);
}
