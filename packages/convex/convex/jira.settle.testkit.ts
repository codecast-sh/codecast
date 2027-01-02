// A function a mutation schedules for "now" really runs in a convex-test world, on a real timer, whenever the test next yields. A
// test that asserts on what was scheduled, or that swaps the fake Jira after a write, then races the job. These two helpers take
// the race away: `settle` lets what is due run and finish (before the test's own fetch is put back, so a late job never reaches
// the real one), and `holding` keeps the jobs a call schedules from running at all, so a test can look at them and run one by hand.
import { onTestFinished } from "bun:test";
import type { convexTest } from "convex-test";

type World = ReturnType<typeof convexTest>;
const open = new Set<World>();

/** Remember a world until its test is over, so that every `settle` of the test waits for its jobs. Returns it as it was given. */
export const tracked = <T extends World>(t: T): T => {
  open.add(t);
  onTestFinished(() => { open.delete(t); });
  return t;
};

// convex-test counts a job as running from the moment its timer fires, so the timers of the jobs due now are counted here until then.
// The job that fills the sync log is scheduled 25 ms ahead (syncOutboxWriter.ts) and counts as one of them: a test reads that log.
// One scheduled for later still has a timer of that length, and is left to run on its own.
const DUE_MS = 25;
let starting = 0;
const timeout = globalThis.setTimeout;
globalThis.setTimeout = ((callback: any, ms?: number, ...rest: any[]) => {
  if ((ms ?? 0) > DUE_MS || !String(new Error().stack).includes("convex-test")) return timeout(callback, ms, ...rest);
  starting++;
  return timeout(() => { starting--; callback(...rest); }, ms);
}) as typeof setTimeout;

/** The five digests of a Jira task live in a table of their own: a task row (which every teammate reads) never holds one, at any moment a test looks. */
const DIGESTS = ["from_jira", "wrote_ever", "sent", "seen", "pushed_over"];
async function noDigestsOnRows(): Promise<void> {
  for (const t of open) {
    const rows: any[] = await t.run(async (ctx: any) => await ctx.db.query("tasks").collect());
    for (const row of rows) for (const k of DIGESTS) if (row.external?.provider === "jira" && k in row.external) throw new Error(`the task ${row._id} holds ${k} on its row (the digests are in issue_sync_digests)`);
  }
}

/**
 * Let every job scheduled for now start, and wait until all of them have finished, the ones they schedule for now too. Then no task row may
 * hold a digest: every test of the Jira sync is checked so, at every settle. A test may settle any number of times.
 */
export async function settle(): Promise<void> {
  do {
    await new Promise<void>((done) => timeout(done, 0));
    await Promise.all([...open].map((t) => t.finishInProgressScheduledFunctions()));
  } while (starting > 0);
  await noDigestsOnRows();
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
