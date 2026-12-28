type Timed = { updated_at?: unknown; started_at?: unknown; _creationTime?: unknown };

const isTime = (t: unknown): t is number => typeof t === "number" && Number.isFinite(t) && t > 0;

/** When a session was last active, or undefined when nothing says. A cached row
 *  can lack `updated_at`: the sync engine reads it as the row's version and
 *  deletes it when the server refuses a write to the row (platform engine,
 *  unguessedRow), until the server next sends the row, which for a session
 *  outside the live list may be never. `others` are other copies of the same
 *  session, best first, asked before the time it started. */
export function sessionActivityAt(row: Timed, ...others: (Timed | undefined)[]): number | undefined {
  if (isTime(row.updated_at)) return row.updated_at;
  return [...others.map((o) => o?.updated_at), row.started_at, row._creationTime].find(isTime);
}
