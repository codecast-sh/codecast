// A function a mutation schedules for "now" really runs in a convex-test world, on a real timer, whenever the test next yields. A
// test that asserts on what was scheduled, or that swaps the fake Jira after a write, then races the job. These two helpers take
// the race away: `settle` lets what is due run and finish (before the test's own fetch is put back, so a late job never reaches
// the real one), and `holding` keeps the jobs a call schedules from running at all, so a test can look at them and run one by hand.
import type { convexTest } from "convex-test";

type World = ReturnType<typeof convexTest>;
const open = new Set<World>();

/** Remember a world, so that `settle` waits for its jobs. Returns it as it was given. */
export const tracked = <T extends World>(t: T): T => {
  open.add(t);
  return t;
};

/** Let every job that is due start, and wait until none is running. Jobs a job schedules for now are waited for too. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 4; round++) {
    await new Promise<void>((done) => setTimeout(done, 0));
    await Promise.all([...open].map((t) => t.finishInProgressScheduledFunctions()));
  }
  open.clear();
}

/** Run `fn` with convex-test's scheduler timers held: what it schedules stays pending (readable, and runnable by hand) and never runs. */
export async function holding<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: any, ms?: number, ...rest: any[]) => (String(new Error().stack).includes("convex-test") ? (0 as any) : real(callback, ms, ...rest))) as typeof setTimeout;
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = real;
  }
}
