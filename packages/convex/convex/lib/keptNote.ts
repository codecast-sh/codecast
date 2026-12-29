// The line a session shows while its machine is kept for its records and recovery leaves it stopped. Pure: the rule
// itself is in recordsHold.ts.

/** What a session on a machine kept for its records shows beside its stop reason, as session_error (lib/recordsHold.ts). */
export const RECORDS_KEPT_NOTE =
  "Its machine is kept for its records, so nothing wakes this session by itself. Once that ends, a stop of the last 8 days is picked up again. A message to it gets through at any time.";

/** Takes that note off again. Part of every patch that ends the stop. */
export const withoutKeptNote = (conv: { session_error?: string | null }): { session_error?: undefined } =>
  conv.session_error === RECORDS_KEPT_NOTE ? { session_error: undefined } : {};
