// When a push that failed is tried again (docs/architecture/issue-sync.md S13).
//
// A rate limit or a server error says "not now", not "no": the edit is still
// ours and nothing else will carry it, since a reconcile leaves a local edit
// that the provider has not changed alone. So the provider's adapter says which
// of its failures are worth another try, and the engine schedules the push of
// the same fields again after a wait. Pure: no Convex, no network.

/** Retries after the first try. Small: a provider that is still refusing after a few minutes keeps the failure on the task. */
export const MAX_PUSH_RETRIES = 3;
export const MIN_RETRY_MS = 1_000;
export const MAX_RETRY_MS = 120_000;
/** The wait when the answer names none, doubled for each retry. */
export const BASE_RETRY_MS = 15_000;

/**
 * How long to wait before retry number `retry` (1 for the first). What the
 * provider asked for wins, kept within [1 s, 2 min] so a bad header can neither
 * hammer it nor park the edit for an hour.
 */
export function retryDelay(askedMs: number | undefined, retry: number): number {
  const wanted = askedMs !== undefined && Number.isFinite(askedMs) ? askedMs : BASE_RETRY_MS * 2 ** (retry - 1);
  return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, Math.round(wanted)));
}

/**
 * The fields of a push to retry that are still ours to push. A field a later
 * push stamped after `since` (the time the failed one gave up) was written by
 * that push, from a newer value, and a retry must not write over it.
 */
export function pendingFields(ext: { field_ts?: Record<string, number> } | undefined, fields: readonly string[], since: number | undefined): string[] {
  return since === undefined ? [...fields] : fields.filter((field) => !((ext?.field_ts?.[field] ?? 0) > since));
}
