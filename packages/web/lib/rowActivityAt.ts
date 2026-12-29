type Timed = { updated_at?: unknown; started_at?: unknown; created_at?: unknown; _creationTime?: unknown };

const isTime = (t: unknown): t is number => typeof t === "number" && Number.isFinite(t) && t > 0;

/** When a cached row (a session, task, doc or plan) last changed, or undefined
 *  when nothing says. A row can lack `updated_at`: the sync engine reads it as
 *  the row's version and deletes it when the server refuses a write to the row
 *  (platform engine, unguessedRow), until the server next sends the row, which
 *  for a session outside the live list may be never. `others` are other copies
 *  of the same row, best first, asked before the time it began. */
export function rowActivityAt(row: Timed, ...others: (Timed | undefined)[]): number | undefined {
  if (isTime(row.updated_at)) return row.updated_at;
  return [...others.map((o) => o?.updated_at), row.started_at, row.created_at, row._creationTime].find(isTime);
}
