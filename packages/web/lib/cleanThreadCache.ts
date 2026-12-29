// The part of a role's transcript its clean view draws, as the store keeps it
// (`cleanThreads`, one row per conversation), and how it joins the live tail.
//
// The server walks the transcript and sends the rows a clean thread is built
// from (convex listCleanMessages, shared cleanRowReducer). Pages end where an
// exchange opens, so they join each other and the raw tail with no turn split.
//
// A leaf module: relative and shared imports only, because the phone's bundle
// reaches it through the shared message hook.
import { opensExchange, storedRowId } from "@codecast/shared/contracts/cleanThreadRows";
import { dedupeReplayedMessages } from "@codecast/shared/contracts/messageReplay";
import { cachedAt } from "./detailRows";

type Row = { _id: string; role: string; timestamp: number; content?: string; message_uuid?: string; tool_calls?: any[]; tool_results?: any[]; images?: any[] };

export type CleanPage<M extends Row = Row> = {
  rows: M[];
  /** Where the older page starts; null at the transcript's beginning. */
  next_before: number | null;
  /** The newest row the page accounts for, drawn or not. */
  until: number | null;
  drawable: number;
  /** The transcript's revision when the page was read: it moves when an older row is edited. */
  revision?: number;
};

export type CleanThreadRow<M extends Row = Row> = {
  _id: string;
  rows: M[];
  before: number | null;
  until: number | null;
  /** The oldest revision any of these rows was read at. */
  revision?: number;
  _cachedAt: number;
};

/** The most rows a thread keeps between visits; older ones load again on scroll. */
export const CLEAN_ROWS_KEPT = 300;

const olderRevision = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));

/** The rows of `older` that are not a second copy of a message in `newer`. */
function notIn<M extends Row>(older: M[], newer: M[]): M[] {
  const uuids = new Set(newer.map((r) => r.message_uuid).filter(Boolean));
  return uuids.size ? older.filter((r) => !r.message_uuid || !uuids.has(r.message_uuid)) : older;
}

/** The newest page over what is held: older rows stay while the page reaches back to them. */
export function withNewestPage<M extends Row>(id: string, held: CleanThreadRow<M> | undefined, page: CleanPage<M>, now: number): CleanThreadRow<M> {
  const start = page.next_before;
  const joins = !!held && start !== null && held.until !== null && start <= held.until;
  let rows = joins ? [...notIn(held.rows.filter((r) => r.timestamp < start), page.rows), ...page.rows] : page.rows;
  // The page may reach further back than what is held.
  const older = joins && (held.before === null || held.before < start);
  let before = older ? held.before : start;
  const revision = older ? olderRevision(held.revision, page.revision) : page.revision;
  if (rows.length > CLEAN_ROWS_KEPT && rows.length > page.rows.length) {
    // The older page reads strictly before the cut's timestamp, so rows that
    // share one are never parted.
    const cut = rows.findIndex((r, i) => i >= rows.length - CLEAN_ROWS_KEPT && opensExchange(r) && rows[i - 1].timestamp !== r.timestamp);
    if (cut > 0) {
      before = rows[cut].timestamp;
      rows = rows.slice(cut);
    }
  }
  return { _id: id, rows, before, until: page.until, revision, _cachedAt: cachedAt(held, now) };
}

/** An older page in front of what is held, or null when the thread moved on while it loaded. */
export function withOlderPage<M extends Row>(held: CleanThreadRow<M> | undefined, before: number, page: CleanPage<M>): CleanThreadRow<M> | null {
  if (!held || held.before !== before) return null;
  return { ...held, rows: [...notIn(page.rows, held.rows), ...held.rows], before: page.next_before, revision: olderRevision(held.revision, page.revision) };
}

/** Whether a row behind the live tail was edited since some of the held ones were read. */
export function cleanThreadEdited(held: CleanThreadRow | undefined, revision: number): boolean {
  return held?.revision !== undefined && held.revision < revision;
}

/** Whether a thread read again from its newest row reaches back over all that is held. */
export function reachesBackOver(fresh: CleanThreadRow, held: CleanThreadRow | undefined): boolean {
  return fresh.before === null || !held || (held.before !== null && fresh.before <= held.before);
}

/** A thread read again in place of the held one, which may have gained newer rows meanwhile. */
export function withReread<M extends Row>(held: CleanThreadRow<M> | undefined, fresh: CleanThreadRow<M>): CleanThreadRow<M> {
  const until = fresh.until ?? 0;
  if (!held || (held.until ?? 0) <= until) return fresh;
  const newer = held.rows.filter((r) => r.timestamp > until);
  return { ...fresh, rows: [...notIn(fresh.rows, newer), ...newer], until: held.until, revision: olderRevision(held.revision, fresh.revision) };
}

/** Whether rows between the held thread and the live tail are in neither. */
export function cleanThreadBehind(held: CleanThreadRow | undefined, tail: readonly Row[]): boolean {
  return !!held && tail.length > 0 && (held.until ?? 0) < tail[0].timestamp;
}

type Bubble = Row & { client_id?: string; _clientId?: string; _isOptimistic?: true; _isQueued?: true; _isFailed?: true; _isSettled?: true };

/** The person's own send, not read back from the transcript yet. Its time is this device's clock. */
const unsent = (r: Bubble) => !!(r._clientId || r._isOptimistic || r._isQueued || r._isFailed || r._isSettled);

/** Whether a held row is, or is a part of, another copy of `live` (messageReplayKey), judged by what its reduction kept. */
function isCopyOf(held: Row, live: Row): boolean {
  if (held._id.endsWith(":place") || held.message_uuid || live.message_uuid) return false;
  if (held.role !== live.role || held.timestamp !== live.timestamp) return false;
  if (held.content && held.content !== live.content) return false;
  const all = (part: any[] | undefined, whole: any[] | undefined, id: (x: any) => unknown) =>
    !part?.length || part.every((p) => whole?.some((w) => id(w) === id(p)));
  return all(held.tool_calls, live.tool_calls, (c) => c.id)
    && all(held.tool_results, live.tool_results, (r) => r.tool_use_id)
    && all(held.images, live.images, (i) => JSON.stringify(i));
}

/**
 * The held rows deleted on the server since they were read. Between `live` and
 * its last row the tail holds every message there is, so one it lacks is gone:
 * an error a later turn superseded, a turn of an abandoned branch.
 */
export function deletedRows<M extends Row>(held: CleanThreadRow<M>, raw: M[], live: number): M[] {
  const read = raw.filter((r) => !unsent(r));
  const last = read[read.length - 1];
  if (!last || last.timestamp < (held.until ?? 0)) return [];
  const ids = new Set(read.map((r) => r._id));
  const uuids = new Set(read.map((r) => r.message_uuid).filter(Boolean));
  return held.rows.filter((r) => r.timestamp > live && r.timestamp < last.timestamp && !ids.has(storedRowId(r))
    && !(r.message_uuid ? uuids.has(r.message_uuid) : read.some((l) => isCopyOf(r, l))));
}

/**
 * The messages a clean view reads: the held thread and the raw tail. Neither
 * may hide what only the other has. Where both reach, the tail wins after
 * `live`, where this visit follows it; its older rows may have been cached
 * before an edit the held thread was read with, so there the held ones win. A
 * held row the live tail lacks (deletedRows) is left out.
 *
 * Up to `until` a live row counts only from the first exchange that opens in
 * the tail: the turn it starts in the middle of may be one the held thread
 * dropped whole, and its rows would join somebody else's. After `until` every
 * tail row counts, since the held thread knows none of them and always keeps
 * the opener of the exchange they continue. A tail that ends before `until` (a
 * thread not read live for a while) says nothing the held one lacks.
 */
export function joinCleanTail<M extends Row>(held: CleanThreadRow<M>, raw: M[], live: number): M[] {
  const until = held.until ?? 0;
  // The row at `until` may have grown in place since the page was read.
  const tail = raw.filter((r) => unsent(r) || r.timestamp > live || r.timestamp >= until);
  const read = tail.filter((r) => !unsent(r));
  const last = read[read.length - 1];
  if (!last || last.timestamp < until) {
    const echoed = new Set(held.rows.map((r) => (r as Bubble).client_id).filter(Boolean));
    const waiting = tail.filter((r) => unsent(r) && !echoed.has((r as Bubble)._clientId));
    return waiting.length ? [...held.rows, ...waiting] : held.rows;
  }
  const first = read.find(opensExchange) ?? read[0];
  const from = opensExchange(first) ? tail.indexOf(first) : 0;
  const start = first.timestamp;
  const shown = tail.filter((r, i) => i >= from || (start > until && r.timestamp >= until) || unsent(r));
  // Rows can share a timestamp, and the tail can begin or end among them, so
  // there the held thread's own order says which side of the tail a row is on.
  const ids = new Set(shown.map((r) => r._id));
  const seam = held.rows.findIndex((r) => storedRowId(r) === first._id);
  const uuids = new Set(shown.map((r) => r.message_uuid).filter(Boolean));
  const inTail = (r: M) => ids.has(storedRowId(r))
    || (r.message_uuid ? uuids.has(r.message_uuid) : r.timestamp >= start && shown.some((l) => isCopyOf(r, l)));
  const gone = new Set(deletedRows(held, raw, live));
  const before: M[] = [];
  const after: M[] = [];
  held.rows.forEach((r, i) => {
    if (inTail(r) || gone.has(r)) return;
    if (r.timestamp < start || (r.timestamp === start && (seam < 0 || i < seam))) before.push(r);
    else if (r.timestamp === last.timestamp) after.push(r);
  });
  const end = shown.indexOf(last) + 1;
  return [...before, ...shown.slice(0, end), ...after, ...shown.slice(end)];
}

/** Whether a standing agent's thread reads as a clean chat: its seat's switch (anchors.clean_chat). */
export function cleanChatOf(anchors: Record<string, { conversation_id?: string | null; clean_chat?: boolean }> | undefined, conversationId: string | undefined): boolean {
  if (!anchors || !conversationId) return false;
  for (const a of Object.values(anchors)) if (a?.conversation_id === conversationId) return !!a.clean_chat;
  return false;
}
