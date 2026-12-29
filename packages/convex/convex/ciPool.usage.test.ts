// The CI pool's on-demand meter under convex-test: awake ticks add the time between them (a gap counts at most two
// minutes), each month has its own row, and the total is what the tick reads against CI_POOL_ON_DEMAND_HOURS.
import { afterEach, describe, expect, setDefaultTimeout, test, setSystemTime } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { poolSettings, usageMonth } from "./ciPool";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

describe("on-demand usage", () => {
  test("counts awake time per tick, caps a gap, and starts each month at zero", async () => {
    const t = convexTest(schema, allModules);
    const t0 = Date.parse("2026-11-30T23:30:00Z");
    const at = async (ms: number, awake: number) => { setSystemTime(new Date(ms)); await t.mutation(internal.ciPool.recordOnDemand, { month: usageMonth(ms), awake }); };
    await at(t0, 1);
    await at(t0 + 60_000, 1);
    await at(t0 + 120_000, 2);
    // Twenty minutes with no on-demand host awake: the next tick counts two minutes, not twenty.
    await at(t0 + 22 * 60_000, 1);
    expect(await t.query(internal.ciPool.onDemandUsage, { month: "2026-11" })).toBe(60 + 60 + 120 + 120);
    await at(Date.parse("2026-12-01T00:00:30Z"), 1);
    expect(await t.query(internal.ciPool.onDemandUsage, { month: "2026-12" })).toBe(60);
    expect(poolSettings({ CI_POOL_ON_DEMAND_HOURS: "0.1" }, 360, "2026-11").onDemand).toBe(false);
  });
});
