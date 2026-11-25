// The command palette's session pool: the server's recents, the scoped local
// cache and the session index, merged into one list newest first.
//
// The palette mounts on every open, but a row it has merged before comes back
// as the same object while its sources are unchanged. Session search caches
// each row's haystack by object (lib/instantSessionSearch), so stable rows
// keep that cache warm across opens instead of rebuilding tens of thousands
// of haystacks on the first key.
import { filterInboxScopeFromState } from "../store/inboxStore";

type Row = { _id: string; updated_at?: number; first_prompt?: string | null; [key: string]: any };

// A row overlaid on another, kept while both halves are the same objects.
const overlaid = new WeakMap<object, { under: object; row: Row }>();
function overlay(under: Row, over: Row): Row {
  const hit = overlaid.get(over);
  if (hit?.under === under) return hit.row;
  const row = { ...under, ...over };
  overlaid.set(over, { under, row });
  return row;
}

// A live row that learns what its session began as from the index row.
const withOrigin = new WeakMap<object, { index: object; row: Row }>();
function learnOrigin(held: Row, index: Row): Row {
  if (held.first_prompt != null || index.first_prompt == null) return held;
  const hit = withOrigin.get(held);
  if (hit?.index === index) return hit.row;
  const row = { ...held, first_prompt: index.first_prompt };
  withOrigin.set(held, { index, row });
  return row;
}

// An index row is the viewer's own session (the index holds only those).
const owned = new WeakMap<object, Row>();
function ownIndexRow(index: Row, meId: unknown): Row {
  let row = owned.get(index);
  if (!row || row.user_id !== meId) owned.set(index, (row = { ...index, user_id: meId }));
  return row;
}

// The last merge's order. The next merge starts from it, so the sort meets an
// almost sorted list (a few rows moved by a heartbeat), which TimSort orders
// in one pass instead of sorting tens of thousands of rows from scratch.
let lastSorted: Row[] = [];

/** Every session the palette can offer, newest first. Workers stay in: the
 *  ranking sinks them below the sessions they serve. */
export function paletteSessionPool(state: Parameters<typeof filterInboxScopeFromState>[0] & { sessionIndex?: Record<string, Row>; currentUser?: { _id: unknown } | null }, serverRows: readonly Row[] | undefined): Row[] {
  const byId = new Map<string, Row>();
  for (const c of serverRows ?? []) byId.set(c._id, c);
  // Scoped like the inbox panel: the store caches sessions across scopes, and
  // an unfiltered merge would resurface a previously viewed scope's rows.
  for (const s of Object.values(filterInboxScopeFromState(state)) as Row[]) {
    const server = byId.get(s._id);
    byId.set(s._id, server ? overlay(server, s) : s);
  }
  // The index (hooks/useSyncSessionIndex) reaches past the month the sessions
  // cache keeps. A row held above stays the live one and only learns what it
  // began as; the index's own rows fill in the rest.
  const meId = state.currentUser?._id;
  for (const row of Object.values(state.sessionIndex ?? {})) {
    const held = byId.get(row._id);
    byId.set(row._id, held ? learnOrigin(held, row) : ownIndexRow(row, meId));
  }
  const rows: Row[] = [];
  const placed = new Set<string>();
  let changed = false;
  for (const prev of lastSorted) {
    const row = byId.get(prev._id);
    if (!row) { changed = true; continue; }
    if (row !== prev) changed = true;
    rows.push(row);
    placed.add(prev._id);
  }
  for (const [id, row] of byId) if (!placed.has(id)) { rows.push(row); changed = true; }
  if (!changed) return lastSorted;
  rows.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  lastSorted = rows;
  return rows;
}
