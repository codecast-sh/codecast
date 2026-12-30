// Which sessions' overviews to read ahead (hooks/useOverviewAhead).

export type AheadSession = { id: string; count: number };
/** What the last read of a session found: its message count then and since when it has stood there, how many messages its overview was written from, and when that was read. */
export type AheadHeld = { count: number; since: number; covers?: number; readAt: number; asked?: boolean };

/** Sessions looked at, from the top of the inbox, and how many one round reads. */
export const AHEAD_ROWS = 80;
export const AHEAD_BATCH = 40;
/** A session that stopped moving is read every round for this long: most overviews of its last turn land by then. */
const SOON_MS = 6 * 60_000;
/** After that, this often, until the last one could have landed: the write under way when the turn ended (PENDING_EXPIRE_MS in
 *  convex/sessionNarratives.ts), the wait after it (SETTLED_WAIT_MS), and the write of the turn itself. */
const LATER_MS = 3 * 60_000;
const WATCH_MS = 30 * 60_000;

/** The next sessions to read: in inbox order those never read or moved since, then those still waiting for the overview of
 *  their last turn, longest unread first. The last read of a wait comes after it is over, so a window hidden through it still looks once. */
export function overviewsToFetch(sessions: readonly AheadSession[], held: ReadonlyMap<string, AheadHeld>, now: number): string[] {
  const fresh: string[] = [];
  const behind: AheadHeld[] = [];
  const idOf = new Map<AheadHeld, string>();
  for (const { id, count } of sessions.slice(0, AHEAD_ROWS)) {
    if (!count) continue;
    const h = held.get(id);
    if (!h || h.count !== count) { fresh.push(id); continue; }
    const watched = h.readAt - h.since;
    if ((h.covers ?? 0) >= count || watched >= WATCH_MS || (watched >= SOON_MS && now - h.readAt < LATER_MS)) continue;
    behind.push(h);
    idOf.set(h, id);
  }
  return [...fresh, ...behind.sort((a, b) => a.readAt - b.readAt).map((h) => idOf.get(h)!)].slice(0, AHEAD_BATCH);
}

/** What a read says of the rows a window holds: those to store, and those whose overview is gone (its words were deleted, or the
 *  session is no longer theirs to read). A row that changed while the read was out was written by a newer answer and stands. */
export function readAgainst<R extends { conversation_id: string }>(ids: readonly string[], rows: readonly R[], before: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>): { store: R[]; gone: string[] } {
  const same = (id: string) => before[id] === now[id];
  const found = new Set(rows.map((r) => r.conversation_id));
  return { store: rows.filter((r) => same(r.conversation_id)), gone: ids.filter((id) => !found.has(id) && !!now[id] && same(id)) };
}
