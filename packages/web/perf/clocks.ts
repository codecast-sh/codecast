// The perf harness's frozen clocks (perf/harness.tsx, perf/prioritiesHarness.tsx).
// The coarse clocks (engine useCoarseNow: 15 s and up) tick on real time, so a
// run that crosses a tick re-renders every relative time on the cards
// (WakeWhen, CardBars) whatever the action did. The owners variants set up
// longest and crossed one: they freeze those clocks, so a run counts only what
// its action caused. Shorter timers (settling, the feeder's) still run. A
// workload whose runs last seconds (tail) freezes every clock from `minMs`
// (1 s: the transcript's size pass and catch-up poll, the 2 s coarse clock).
const COARSE_CLOCK_MS = 5_000;
// What each frozen clock would have run, by its interval: a workload fires one
// by hand to measure what a tick costs (priorities-clock).
export const frozenTicks: { ms: number; fn: () => void }[] = [];
export function freezeCoarseClocks(w: any, minMs = COARSE_CLOCK_MS): void {
  const real = globalThis.setInterval;
  const frozen = ((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) => {
    if ((ms ?? 0) < minMs) return real(fn, ms, ...rest);
    frozenTicks.push({ ms: ms ?? 0, fn: () => fn(...rest) });
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.setInterval = frozen;
  w.setInterval = frozen;
}
