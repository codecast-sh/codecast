// Which sessions' overviews to read ahead (hooks/useOverviewAhead).

export type AheadSession = { id: string; count: number };
/** What the last read of a session found: its message count then and since when it has stood there, how many messages its overview was written from, and when that was read. */
export type AheadHeld = { count: number; since: number; covers?: number; readAt: number; asked?: number };

/** How many sessions one round reads. */
export const AHEAD_BATCH = 40;
/** A session that stopped moving is read every round for this long: most overviews of its last turn land by then. */
const SOON_MS = 6 * 60_000;
/** After that, this often, until the last one could have landed: the write under way when the turn ended (PENDING_EXPIRE_MS in
 *  convex/sessionNarratives.ts), the wait after it (SETTLED_WAIT_MS), and the write of the turn itself. */
const LATER_MS = 3 * 60_000;
const WATCH_MS = 30 * 60_000;
/** One that still has none is read, and asked for, again after this: its write failed, its agent was mid-turn, or the day's share was spent. */
export const ASK_AGAIN_MS = 60 * 60_000;

/** The next sessions to read: in inbox order those never read, then those that moved since, longest unread first, so the busy ones never keep the rest from a turn; then those still waiting for the overview of
 *  their last turn, longest unread first. The last read of a wait comes after it is over, so a window hidden through it still looks once. */
export function overviewsToFetch(sessions: readonly AheadSession[], held: ReadonlyMap<string, AheadHeld>, now: number): string[] {
  const unread: string[] = [];
  const moved: AheadHeld[] = [];
  const behind: AheadHeld[] = [];
  const idOf = new Map<AheadHeld, string>();
  for (const { id, count } of sessions) {
    if (!count) continue;
    const h = held.get(id);
    if (!h) { unread.push(id); continue; }
    idOf.set(h, id);
    if (h.count !== count) { moved.push(h); continue; }
    const watched = h.readAt - h.since;
    if (!h.covers && now - h.readAt >= ASK_AGAIN_MS) { behind.push(h); continue; }
    if ((h.covers ?? 0) >= count || watched >= WATCH_MS || (watched >= SOON_MS && now - h.readAt < LATER_MS)) continue;
    behind.push(h);
  }
  const longestUnread = (held: AheadHeld[]) => held.sort((a, b) => a.readAt - b.readAt).map((h) => idOf.get(h)!);
  return [...unread, ...longestUnread(moved), ...longestUnread(behind)].slice(0, AHEAD_BATCH);
}

/** What a read says of the rows a window holds: those to store, and those whose overview is gone (its words were deleted, or the
 *  session is no longer theirs to read). A row that changed while the read was out was written by a newer answer and stands. */
export function readAgainst<R extends { conversation_id: string }>(ids: readonly string[], rows: readonly R[], before: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>): { store: R[]; gone: string[] } {
  const same = (id: string) => before[id] === now[id];
  const found = new Set(rows.map((r) => r.conversation_id));
  return { store: rows.filter((r) => same(r.conversation_id)), gone: ids.filter((id) => !found.has(id) && !!now[id] && same(id)) };
}
