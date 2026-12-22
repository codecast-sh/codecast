// The merge review of #628, on the retry behind every purge page: the setter and each next page queue it. Each case fails without its wiring.
import { afterEach, describe, expect, test } from "bun:test";
import { internal } from "./_generated/api";
import { PURGE_BUDGET } from "./lib/optOutPurge";
import { world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const jobs = (w: Awaited<ReturnType<typeof world>>, name: string) => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes(name)));

describe("the retry behind every purge page", () => {
  test("the setter queues the first page with a retry behind it", async () => {
    const w = await world();
    await w.optOut(w.quiet);
    const retries = await jobs(w, "ingest:purgeRetry");
    expect(retries.map((j) => j.args[0])).toEqual([{ user_id: w.quiet, attempt: 1 }]);
    expect((await jobs(w, "ingest:purgeOptedOut")).map((j) => (j.args[0] as any).watch)).toEqual([retries[0]._id]);
  });

  test("a page with more behind it queues the next one with a retry of its own", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < PURGE_BUDGET + 5; i++) await ctx.db.insert("daemon_logs", { user_id: w.quiet, level: "error" as const, message: `line ${i}`, timestamp: i });
    });
    await w.flag(w.quiet);
    expect(await jobs(w, "ingest:purgeOptedOut")).toHaveLength(0);
    await w.t.mutation(internal.ingest.purgeOptedOut, { user_id: w.quiet });
    const retries = await jobs(w, "ingest:purgeRetry");
    expect(retries.map((j) => j.args[0])).toEqual([{ user_id: w.quiet, attempt: 1 }]);
    expect((await jobs(w, "ingest:purgeOptedOut")).map((j) => (j.args[0] as any).watch)).toEqual([retries[0]._id]);
  });
});
