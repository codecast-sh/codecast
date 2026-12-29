// How late scheduled jobs start (ct-120859): a probe's delay once it ran, its wait so far while it has not, and a new
// probe after one that was lost.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const T0 = Date.parse("2026-12-28T18:10:00Z");
const at = (minutes: number) => setSystemTime(new Date(T0 + minutes * 60_000));
const realTimeout = globalThis.setTimeout;
// The queue: a scheduled job starts when the test says so.
let held: Array<() => void> = [];

const hold = () => { globalThis.setTimeout = ((fn: () => void) => { held.push(fn); return 0; }) as any; };

beforeEach(() => { held = []; hold(); at(0); });
afterEach(() => { globalThis.setTimeout = realTimeout; setSystemTime(); });

const world = () => {
  const t = convexTest(schema, allModules);
  return {
    t,
    take: () => t.mutation(internal.jobLag.take, {}),
    drain: async () => {
      globalThis.setTimeout = realTimeout;
      for (const fn of held.splice(0)) fn();
      await t.finishInProgressScheduledFunctions();
      hold();
    },
  };
};

test("a queue that stands still shows itself while it does, and the whole delay once it moves", async () => {
  const w = world();
  expect(await w.take()).toBeNull();
  at(2);
  expect(await w.take()).toEqual({ seconds: 120, waiting: true });
  at(26);
  expect(await w.take()).toEqual({ seconds: 1560, waiting: true });
  // One probe waits, however long the queue stands.
  expect(held).toHaveLength(1);
  await w.drain();
  at(28);
  expect(await w.take()).toEqual({ seconds: 1560, waiting: false });
  // The row remembers the delay until the next probe has started (lib/optionalWork).
  expect(await w.t.run((ctx: any) => ctx.db.query("job_probes").first())).toMatchObject({ last_ms: 26 * 60_000 });
  await w.drain();
  at(30);
  expect(await w.take()).toEqual({ seconds: 0, waiting: false });
});

test("a probe that was canceled is replaced, not counted as waiting for ever", async () => {
  const w = world();
  await w.take();
  await w.t.run(async (ctx: any) => { await ctx.scheduler.cancel((await ctx.db.query("job_probes").first()).job_id); });
  at(5);
  expect(await w.take()).toBeNull();
  at(7);
  expect(await w.take()).toEqual({ seconds: 120, waiting: true });
});
