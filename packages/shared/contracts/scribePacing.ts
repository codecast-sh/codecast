// Silence long enough to count as a conversational gap. The endpointer closes
// a turn at ENDPOINT_SILENCE_MS (1.2 s); a gap is a real lull, not a pause.
export const GAP_MS = 2_500;
export const FLUSH_MIN_INTERVAL_MS = 8_000;
// The hold limit: how long undelivered words may wait for a lull before the
// engine flushes mid-conversation. Also unwedges a pipe whose VAD sticks with
// `speaking` true, which would otherwise block delivery forever.
export const MAX_HOLD_MS = 30_000;
// The hold limit while every fed agent is mid-turn. The server holds context
// for a busy agent anyway and delivers it when the turn ends, so a flush in
// that window only spends a mutation and an action to be told to wait; the
// engine flushes rarely instead. A line that names an agent flushes on the
// next lull as usual, so an ask reaches a working agent at once.
export const WORKING_HOLD_MS = 180_000;

/** Whether the gap watcher flushes on this tick. Pure, so the cadence is one
 *  readable rule with tests: never within FLUSH_MIN_INTERVAL_MS of the last
 *  flush; then on a lull, or when the oldest words have waited the hold
 *  limit. A busy room of agents that nobody addressed gets only the long
 *  hold, never the lull. */
export function flushDue(opts: {
  sinceFlushMs: number;
  anySpeaking: boolean;
  quietForMs: number | null;
  heldForMs: number | null;
  busy: boolean;
  addressed: boolean;
}): boolean {
  if (opts.sinceFlushMs < FLUSH_MIN_INTERVAL_MS) return false;
  const waitForTurn = opts.busy && !opts.addressed;
  const quiet = !opts.anySpeaking && opts.quietForMs !== null && opts.quietForMs >= GAP_MS;
  const limit = waitForTurn ? WORKING_HOLD_MS : MAX_HOLD_MS;
  const heldTooLong = opts.heldForMs !== null && opts.heldForMs >= limit;
  return (quiet && !waitForTurn) || heldTooLong;
}
