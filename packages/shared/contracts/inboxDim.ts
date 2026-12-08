// Dim and the stashed row's "Ran 5m ago": derived from stamps at read time.

/** Dim: the person quieted a row where it sits, until something happens in
 *  it. One stamp (inbox_dimmed_at), the state derived: the row reads dimmed
 *  until a newer turn opens (a trigger, a message from anyone: last_turn_at)
 *  or the agent pins its state at the end of a turn (thread_state_at). A stale
 *  stamp behind newer activity is inert, so nothing has to clear it. */
export function isDimmed(row: { inbox_dimmed_at?: number | null; last_turn_at?: number | null; thread_state_at?: number | null }): boolean {
  const at = row.inbox_dimmed_at;
  if (!at) return false;
  return !((row.last_turn_at ?? 0) > at || (row.thread_state_at ?? 0) > at);
}

/** A stashed session a wake ran since the stash: "Ran 5m ago", so the person
 *  sees it working out of sight and can bring it back. Null when it has not
 *  run since. */
export function ranSinceStashWords(row: { inbox_stashed_at?: number | null; last_turn_at?: number | null }, now: number): string | null {
  const ran = row.last_turn_at;
  if (!ran || !row.inbox_stashed_at || ran <= row.inbox_stashed_at) return null;
  const minutes = Math.max(0, Math.floor((now - ran) / 60000));
  if (minutes < 1) return "Ran just now";
  if (minutes < 60) return `Ran ${minutes}m ago`;
  if (minutes < 1440) return `Ran ${Math.floor(minutes / 60)}h ago`;
  return `Ran ${Math.floor(minutes / 1440)}d ago`;
}
