// The perf harness's frozen clocks (perf/harness.tsx, perf/prioritiesHarness.tsx).
// The coarse clocks (engine useCoarseNow: 15 s and up) tick on real time, so a
// run that crosses a tick re-renders every relative time on the cards
// (WakeWhen, CardBars) whatever the action did. The owners variants set up
// longest and crossed one: they freeze those clocks, so a run counts only what
// its action caused. Shorter timers (settling, the feeder's) still run.
const COARSE_CLOCK_MS = 5_000;
// What each frozen clock would have run, by its interval: a workload fires one
// by hand to measure what a tick costs (priorities-clock).
export const frozenTicks: { ms: number; fn: () => void }[] = [];
export function freezeCoarseClocks(w: any): void {
  const real = globalThis.setInterval;
  const frozen = ((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) => {
    if ((ms ?? 0) < COARSE_CLOCK_MS) return real(fn, ms, ...rest);
    frozenTicks.push({ ms: ms ?? 0, fn: () => fn(...rest) });
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.setInterval = frozen;
  w.setInterval = frozen;
}

/** Holds every timer of exactly `ms` (a feeder's rest between two reads), so a slow run never crosses one. The returned
 *  call runs those due, as the clock would. */
export function holdTimeouts(w: any, ms: number): () => void {
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  const held = new Map<unknown, () => void>();
  const hold = ((fn: (...args: any[]) => void, after?: number, ...rest: any[]) => {
    if (after !== ms) return set(fn, after, ...rest);
    const id = {};
    held.set(id, () => fn(...rest));
    return id;
  }) as unknown as typeof setTimeout;
  const drop = ((id: any) => { if (!held.delete(id)) clear(id); }) as typeof clearTimeout;
  globalThis.setTimeout = w.setTimeout = hold;
  globalThis.clearTimeout = w.clearTimeout = drop;
  return () => { const due = [...held.values()]; held.clear(); for (const fn of due) fn(); };
}
