// SYNC ACTIVITY — the quiescence inputs for the digest compare
// (docs/architecture/sync-convergence.md C6, gate 4).
//
// A compare that runs mid catch-up reports ordinary eventual consistency as
// drift, so the compare prefers a moment when the appliers are quiet: no
// ROW-channel apply just now, and nothing in flight that will apply more (a
// sync-log range, a reconcile crawl page, a recovery poll). On an account that
// is never quiet it asks instead whether a whole sync-log pass has run since a
// row first looked wrong. This module is those clocks and that counter, and
// nothing else. It is a LEAF
// (no store import) so the store's syncTable, the hooks and the compare can
// all reach it without a cycle.
//
// Not counted: the liveness overlay apply. The overlay is the compare's own
// input (facts and stamps from ONE payload), so applying it moves both sides
// of the comparison together and proves nothing about catch-up state.

export type SyncInflightKind = "range" | "crawl" | "poll";

let _lastApplyMono = Number.NEGATIVE_INFINITY;
let _applySeq = 0;
let _lastRangePassStartMono = Number.NEGATIVE_INFINITY;
const _inflight: Record<SyncInflightKind, number> = { range: 0, crawl: 0, poll: 0 };

// Receipt clock for payload age (sync-convergence C2): monotonic where
// available — immune to wall-clock jumps across sleep/NTP — with Date.now()
// as the last resort. The ONE receipt clock: the store's applier, the compare
// and this module all read it from here.
export function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** A row channel applied a payload (syncTable on a replica collection). */
export function noteSyncApply(): void {
  _lastApplyMono = monotonicNow();
  _applySeq++;
}

/** Monotonic time of the last row apply; -Infinity when none happened yet. */
export function lastSyncApplyMono(): number {
  return _lastApplyMono;
}

/** Bumps on every apply — a cheap "anything applied since?" token. */
export function syncApplySeq(): number {
  return _applySeq;
}

/** Mark a catch-up operation in flight; call the returned release exactly once.
 *  Pass `completed` only when a range replayed the person's whole log. */
export function beginSyncInflight(kind: SyncInflightKind): (completed?: boolean) => void {
  _inflight[kind]++;
  const startedAt = monotonicNow();
  let released = false;
  return (completed = false) => {
    if (released) return;
    released = true;
    _inflight[kind] = Math.max(0, _inflight[kind] - 1);
    if (completed && kind === "range") _lastRangePassStartMono = startedAt;
  };
}

/** When the last completed sync-log pass STARTED; -Infinity when none has.
 *  Everything the server had logged by then has been applied here, so a row
 *  that was already wrong before it and is still wrong is not merely late. */
export function lastRangePassStartMono(): number {
  return _lastRangePassStartMono;
}

export function syncInflightCount(): number {
  return _inflight.range + _inflight.crawl + _inflight.poll;
}

/** Test seam: the simulation keeps one activity clock per window and swaps it with the window. */
export function __setSyncActivityForTests(
  lastApplyMono: number,
  applySeq: number,
  rangePassStartMono: number = Number.NEGATIVE_INFINITY,
): void {
  _lastApplyMono = lastApplyMono;
  _applySeq = applySeq;
  _lastRangePassStartMono = rangePassStartMono;
}

export function __resetSyncActivityForTests(): void {
  __setSyncActivityForTests(Number.NEGATIVE_INFINITY, 0);
  _inflight.range = 0;
  _inflight.crawl = 0;
  _inflight.poll = 0;
}

// Read-only view for drivers (`cast app wait-settle`, the dev console). Always
// on, like `__syncReplication`: a driver against a production build has no
// store handle, and this is the one signal that says catch-up is quiet.
if (typeof window !== "undefined") {
  (window as any).__syncActivity = {
    inflight: () => ({ ..._inflight, total: syncInflightCount() }),
    applySeq: () => _applySeq,
    lastApplyMono: () => _lastApplyMono,
    now: monotonicNow,
  };
}
