// The merge review of #628, on a person's error occurrences: the group only they hit, split across pages, and how much
// one purge page reads. Each case fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { getConvexSize } from "convex/values";
import { validateIngestBatch } from "@codecast/shared/contracts/ingest";
import { internal } from "./_generated/api";
import { PURGE_BUDGET } from "./lib/optOutPurge";
import { purgeSamples, READ_UNIT_BYTES, SAMPLE_MAX_BYTES, SAMPLE_READ_UNITS } from "./lib/optOutGroups";
import { errorFor, words, world } from "./telemetryOptOut.testkit";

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

/** Samples at the widest the stores hold: three-byte characters, and tags the way their JSON is longest. */
const FAT = { message: "\u3042".repeat(2000), stack: "\u3042".repeat(16384), url: "\u3042".repeat(2048), tags_json: "x".repeat(120_000), context_json: "\u3042".repeat(8192) };

describe("what a page reads of occurrences", () => {
  test("a sample the ingest door stores never holds more than SAMPLE_MAX_BYTES, with characters counted as bytes", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const wide = (n: number) => "\u3042".repeat(n);
    const tags = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`\u0001`.repeat(199) + String.fromCharCode(65 + i), "\u0001".repeat(300)]));
    const item = { type: "error", message: wide(3000), stack: wide(20000), url: wide(3000), user: { id: wide(300), email: wide(300), name: wide(300) }, replay_id: wide(300), tags, context: { c: wide(8170) }, at: Date.now() };
    // The door's own clipping, then the write it hands to applyBatch.
    const checked = validateIngestBatch({ sdk: { name: "t", version: "1" }, release: wide(300), environment: wide(300), items: [item] });
    if (!checked.ok) throw new Error(checked.error);
    expect(checked.rejected).toEqual([]);
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(checked.items), release: checked.envelope.release, environment: checked.envelope.environment });
    const sample = (await w.t.run(async (ctx) => await ctx.db.query("event_samples").collect()))[0];
    const size = getConvexSize(sample as any);
    expect(size).toBeLessThanOrEqual(SAMPLE_MAX_BYTES);
    // The bound is the real widest case, not a loose guess: the door's own clipping leaves a sample within a fifth of it.
    expect(size).toBeGreaterThan(SAMPLE_MAX_BYTES * 0.8);
  });

  test("a page over groups of such samples stays inside the read limit of a transaction, and the purge still ends", async () => {
    const w = await world({ limits: true });
    const mine = await w.sourceOf(w.loud);
    const quin = { id: w.quiet, email: "Quin@acme.dev" };
    // Three groups of twenty, each only the person's: every proof reads its whole group.
    // A batch keeps a few of its occurrences as samples, so each group is fed by several.
    for (const message of words(3, "wide group")) {
      for (let batch = 0; batch < 4; batch++) await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(Array.from({ length: 5 }, () => errorFor(message, quin))) });
    }
    const ids = await w.t.run(async (ctx) => {
      for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined });
      return (await ctx.db.query("event_samples").collect()).map((s) => s._id);
    });
    expect(ids).toHaveLength(60);
    for (const id of ids) await w.t.run(async (ctx) => await ctx.db.patch(id, FAT));
    await w.flag(w.quiet);
    await w.t.mutation(internal.ingest.purgeOptedOut, { user_id: w.quiet });
    await w.drain(w.quiet);
    const left = await w.t.run(async (ctx) => ({ groups: await ctx.db.query("event_groups").collect(), samples: await ctx.db.query("event_samples").collect(), aliases: await ctx.db.query("event_group_users").collect() }));
    expect(left.samples).toEqual([]);
    expect(left.groups).toEqual([]);
    expect(left.aliases).toEqual([]);
  });

  test("a group whose proof would not fit what the page has left waits for the next page", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const quin = { id: w.quiet, email: "Quin@acme.dev" };
    for (const message of words(3, "small group")) await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(Array.from({ length: 4 }, () => errorFor(message, quin))) });
    await w.t.run(async (ctx) => { for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined }); });
    await w.flag(w.quiet);
    const groups = () => w.t.run(async (ctx) => (await ctx.db.query("event_groups").collect()).map((g) => g.title));
    expect(await groups()).toHaveLength(3);
    // The first group is proven and goes: its twelve samples were read by the page and the proof of the second no longer fits.
    expect(await w.t.run(async (ctx) => await purgeSamples(ctx as any, w.quiet, await ctx.db.get(w.quiet), PURGE_BUDGET))).toBeGreaterThanOrEqual(PURGE_BUDGET);
    expect(await groups()).toHaveLength(2);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("event_samples").collect()).length)).toBe(8);
    // The next page finds the rest where the data says.
    expect(await w.drain(w.quiet)).toBeGreaterThanOrEqual(1);
    expect(await groups()).toEqual([]);
  });

  test("a sample read is charged by its size: a page reads at most budget units of them", () => {
    expect(SAMPLE_READ_UNITS * READ_UNIT_BYTES).toBeGreaterThanOrEqual(SAMPLE_MAX_BYTES);
    expect(PURGE_BUDGET * READ_UNIT_BYTES).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});
