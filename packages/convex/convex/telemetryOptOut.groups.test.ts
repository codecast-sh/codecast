// The merge review of #628, on a person's error occurrences: the group only they hit, split across pages, and how much
// one purge page reads. Each case fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { internal } from "./_generated/api";
import { purgeSamples } from "./lib/optOutGroups";
import { world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("a group that is only theirs, split across pages with two names", () => {
  test("goes with its rows on the first page instead of surviving empty", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const quin = (name: string) => ({ id: String(w.quiet), email: "quin@acme.dev", name });
    const at = Date.now();
    const item = (user: object) => ({ type: "error", message: "lonely boom", at, user });
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify([item(quin("Quin A")), item(quin("Quin B"))]) });
    // The promotion has settled: without this a new group is kept for that reason before any proof.
    await w.t.run(async (ctx) => { for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined }); });
    await w.flag(w.quiet);
    // A budget of one sample a page: the two samples (two names) sit on two pages.
    for (let i = 0; i < 2; i++) await w.t.run(async (ctx) => await purgeSamples(ctx as any, w.quiet, await ctx.db.get(w.quiet), 2));
    const left = await w.t.run(async (ctx) => ({ groups: await ctx.db.query("event_groups").collect(), samples: await ctx.db.query("event_samples").collect(), aliases: await ctx.db.query("event_group_users").collect() }));
    expect(left.groups).toEqual([]);
    expect(left.samples).toEqual([]);
    expect(left.aliases).toEqual([]);
  });
});
