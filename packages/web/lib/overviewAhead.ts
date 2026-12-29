// Which sessions' overviews to read ahead (hooks/useOverviewAhead).

export type AheadSession = { id: string; count: number };
/** What the last read of a session found: its message count then, how many messages its overview was written from, reads at that count. */
export type AheadHeld = { count: number; covers?: number; tries: number; asked?: boolean };

/** Sessions looked at, from the top of the inbox, and how many one round reads. */
export const AHEAD_ROWS = 80;
export const AHEAD_BATCH = 40;
/** A session that stopped moving gets this many reads for its overview to land. */
const TRIES = 6;

/** The next sessions to read, in inbox order: never read, moved since, or still waiting for the overview of their last turn. */
export function overviewsToFetch(sessions: readonly AheadSession[], held: ReadonlyMap<string, AheadHeld>): string[] {
  return sessions
    .slice(0, AHEAD_ROWS)
    .filter(({ id, count }) => {
      if (!count) return false;
      const h = held.get(id);
      return !h || h.count !== count || ((h.covers ?? 0) < count && h.tries < TRIES);
    })
    .slice(0, AHEAD_BATCH)
    .map((s) => s.id);
}
