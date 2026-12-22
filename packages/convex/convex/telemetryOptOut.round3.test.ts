// The third review of the opt-out's stored-data delete: each case fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { purgeSamples } from "./lib/optOutGroups";
import { PURGE_RETRY_MS, schedulePurgePage } from "./lib/telemetryOptOut";
import { errorFor, world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const keysOf = async (w: Awaited<ReturnType<typeof world>>) => (await w.deleteJobs()).flatMap((j) => (j.args[0] as any).keys as string[]);
const jobs = (w: Awaited<ReturnType<typeof world>>, name: string) => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes(name)));

/** A recording the person's drop turned into a stub, and the source it sits in. */
async function stubbed() {
  const w = await world();
  const mine = await w.sourceOf(w.loud);
  await w.manifest(mine.key, "ph1", { id: w.quiet });
  await w.flag(w.quiet);
  await w.manifest(mine.key, "ph1", { id: w.quiet });
  const stub = (await w.rows())[0];
  expect(stub.opted_out_at).toBeDefined();
  return { w, mine, stub };
}

describe("a chain that begins on a stub (finding 4)", () => {
  test("writes nothing to the row, schedules no step and deletes the carry", async () => {
    const { w, stub } = await stubbed();
    await w.t.mutation(internal.sources.replayRest.begin, { replay_id: stub._id, carry_key: "replays/s/ph1/carry-new", next_blob: 1, blobs: 4 });
    expect(await w.t.run(async (ctx) => await ctx.db.get(stub._id))).toEqual(stub);
    expect(await jobs(w, "replayRest:step")).toHaveLength(0);
    expect(await keysOf(w)).toContain("replays/s/ph1/carry-new");
  });

  test("still starts on a live row, and keeps its carry", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "ph2", { id: w.loud });
    const row = (await w.rows())[0];
    await w.t.mutation(internal.sources.replayRest.begin, { replay_id: row._id, carry_key: "replays/s/ph2/carry", next_blob: 1, blobs: 4 });
    expect((await w.rows())[0].import_rest?.carry_key).toBe("replays/s/ph2/carry");
    expect(await jobs(w, "replayRest:step")).toHaveLength(1);
    expect(await keysOf(w)).not.toContain("replays/s/ph2/carry");
  });

  test("a step of a chain a drop overtook reads nothing from the vendor and leaves the row alone", async () => {
    const { w, stub } = await stubbed();
    // Whatever a stub still held of a chain (a row the drop replaced keeps none; this is the worst case).
    await w.t.run(async (ctx) => await ctx.db.patch(stub._id, { provider: "posthog", import_rest: { gen: 7, next_blob: 1, blobs: 4, carry_key: "replays/s/ph1/carry", updated_at: 1 } }));
    const before = (await w.rows())[0];
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: any) => {
      calls.push(String(url));
      return await real(url, init);
    }) as any;
    await w.t.action(internal.sources.replayRest.step, { replay_id: stub._id, gen: 7 });
    expect(calls).toEqual([]);
    expect((await w.rows())[0]).toEqual(before);
  });
});

describe("a person's samples in one group across two pages with two names (nit)", () => {
  test("the group's people count goes down once", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const quin = (name: string) => ({ id: String(w.quiet), email: "quin@acme.dev", name });
    const at = Date.now();
    const item = (user: object) => ({ type: "error", message: "shared boom", at, user });
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify([item(quin("Quin A")), item(quin("Quin B")), item({ id: String(w.loud), email: "lou@acme.dev" })]) });
    const users = () => w.t.run(async (ctx) => (await ctx.db.query("event_groups").first())!.users);
    expect(await users()).toBe(2);
    await w.flag(w.quiet);
    // A budget of one sample a page: the person's two samples (two names) take two pages.
    for (let i = 0; i < 2; i++) await w.t.run(async (ctx) => await purgeSamples(ctx as any, w.quiet, await ctx.db.get(w.quiet), 2));
    expect(await w.t.run(async (ctx) => (await ctx.db.query("event_samples").collect()).filter((s) => s.user?.id === String(w.quiet)).length)).toBe(0);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("event_group_users").collect()).map((a) => a.user_key))).toEqual([String(w.loud), "lou@acme.dev"].map((k) => k.toLowerCase()));
    expect(await users()).toBe(1);
  });
});

describe("a group that counted more than the samples it keeps (nit)", () => {
  test("is kept without a read of its samples for the proof", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const quin = { id: String(w.quiet), email: "quin@acme.dev" };
    const at = Date.now();
    const items = [{ type: "error", message: "busy boom", at, user: quin }, ...Array.from({ length: 24 }, () => ({ type: "error", message: "busy boom", at, user: { id: String(w.loud), email: "lou@acme.dev" } }))];
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(items) });
    // The promotion has settled: without this a new group is kept for that reason before any proof.
    await w.t.run(async (ctx) => { for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined }); });
    const group = (await w.t.run(async (ctx) => await ctx.db.query("event_groups").first()))!;
    expect(group.count).toBeGreaterThan(20);
    await w.flag(w.quiet);
    const reads = await w.t.run(async (ctx) => {
      let n = 0;
      const db = new Proxy(ctx.db as any, {
        get(target, prop) {
          if (prop === "query") return (table: string) => (table === "event_samples" && n++, target.query(table));
          const fn = target[prop];
          return typeof fn === "function" ? fn.bind(target) : fn;
        },
      });
      await purgeSamples({ db, scheduler: ctx.scheduler }, w.quiet, null, 99);
      return n;
    });
    // The one read that finds the person's own samples (by_user_at): none to prove a group theirs alone.
    expect(reads).toBe(1);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("event_groups").collect()).length)).toBe(1);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("event_samples").collect()).filter((s) => s.user?.id === String(w.quiet)).length)).toBe(0);
  });
});

describe("a purge page that fails (nit)", () => {
  /** A group shared with another person, whose tally the purge cannot read until it is repaired. */
  async function failing() {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify([errorFor("shared boom", { id: w.quiet, email: "quin@acme.dev" }), errorFor("shared boom", { id: w.loud, email: "lou@acme.dev" })]) });
    const good = await w.t.run(async (ctx) => {
      const g = (await ctx.db.query("event_groups").first())!;
      const tally = await ctx.db.query("event_group_tallies").withIndex("by_group", (q) => q.eq("group_id", g._id)).first();
      return { group: g._id, tally: tally?._id ?? null, json: tally?.fields_json ?? null };
    });
    const setTally = (json: string) =>
      w.t.run(async (ctx) => {
        if (good.tally) await ctx.db.patch(good.tally, { fields_json: json });
        else await ctx.db.insert("event_group_tallies", { group_id: good.group, fields_json: json, updated_at: 1 });
      });
    await setTally("{ not json");
    await w.flag(w.quiet);
    const mine1 = () => w.t.run(async (ctx) => (await ctx.db.query("event_samples").collect()).filter((s) => s.user?.id === String(w.quiet)).length);
    return { w, repair: () => (good.tally ? setTally(good.json!) : w.t.run(async (ctx) => { for (const t of await ctx.db.query("event_group_tallies").collect()) await ctx.db.delete(t._id); })), mine1 };
  }

  test("leaves its retry scheduled, and the retry finishes the purge", async () => {
    const { w, repair, mine1 } = await failing();
    await w.t.run(async (ctx) => await schedulePurgePage(ctx, w.quiet));
    const retry = (await jobs(w, "ingest:purgeRetry"))[0];
    expect(retry.args[0]).toEqual({ user_id: w.quiet, attempt: 1 });
    expect(retry.scheduledTime - retry._creationTime).toBeGreaterThanOrEqual(PURGE_RETRY_MS[0] - 1000);
    const page = (await jobs(w, "ingest:purgeOptedOut")).find((j) => (j.args[0] as any).watch === retry._id)!;
    expect(page).toBeDefined();
    await expect(w.t.mutation(internal.ingest.purgeOptedOut, page.args[0] as any)).rejects.toThrow();
    expect(await mine1()).toBe(1);
    // The failed page cancelled nothing: its retry is still waiting.
    expect((await jobs(w, "ingest:purgeRetry")).find((j) => j._id === retry._id)!.state.kind).toBe("pending");
    await repair();
    await w.t.mutation(internal.ingest.purgeRetry, retry.args[0] as any);
    const again = (await jobs(w, "ingest:purgeOptedOut")).filter((j) => (j.args[0] as any).watch && (j.args[0] as any).watch !== retry._id);
    expect(again).toHaveLength(1);
    const next = (await jobs(w, "ingest:purgeRetry")).find((j) => j._id === (again[0].args[0] as any).watch)!;
    expect(next.args[0]).toEqual({ user_id: w.quiet, attempt: 2 });
    expect(next.scheduledTime - next._creationTime).toBeGreaterThanOrEqual(PURGE_RETRY_MS[1] - 1000);
    // The page the retry queued runs, finishes the purge and cancels the retry behind it.
    await w.t.mutation(internal.ingest.purgeOptedOut, again[0].args[0] as any);
    expect(await mine1()).toBe(0);
    expect((await jobs(w, "ingest:purgeRetry")).find((j) => j._id === next._id)!.state.kind).toBe("canceled");
  });

  test("stops retrying after the last wait: that page carries no retry behind it", async () => {
    const { w } = await failing();
    await w.t.mutation(internal.ingest.purgeRetry, { user_id: w.quiet, attempt: PURGE_RETRY_MS.length });
    const page = (await jobs(w, "ingest:purgeOptedOut")).filter((j) => (j.args[0] as any).user_id === w.quiet);
    expect(page.every((j) => (j.args[0] as any).watch === undefined)).toBe(true);
    expect((await jobs(w, "ingest:purgeRetry")).filter((j) => (j.args[0] as any).attempt > PURGE_RETRY_MS.length)).toHaveLength(0);
  });

  test("a page that runs cancels the retry behind it, even when it leaves nothing more", async () => {
    const w = await world();
    await w.flag(w.quiet);
    await w.t.run(async (ctx) => await schedulePurgePage(ctx, w.quiet));
    const retry = (await jobs(w, "ingest:purgeRetry"))[0];
    const page = (await jobs(w, "ingest:purgeOptedOut")).find((j) => (j.args[0] as any).watch === retry._id)!;
    await w.t.mutation(internal.ingest.purgeOptedOut, page.args[0] as any);
    expect((await jobs(w, "ingest:purgeRetry")).find((j) => j._id === retry._id)!.state.kind).toBe("canceled");
  });
});
