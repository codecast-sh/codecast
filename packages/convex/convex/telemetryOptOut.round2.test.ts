// The second review of the opt-out's stored-data delete: each case fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { purgeOptedOutPage } from "./lib/optOutPurge";
import { purgeSamples } from "./lib/optOutGroups";
import { errorFor, world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const keysOf = async (w: Awaited<ReturnType<typeof world>>) => (await w.deleteJobs()).flatMap((j) => (j.args[0] as any).keys as string[]);
const noCounts = { clicks: 0, errors: 0, failed_requests: 0 };
const saveArgs = (replay_id: Id<"replays">, keys: string[], extra: Record<string, unknown> = {}) => ({ replay_id, provider: "posthog" as const, chunk_keys: keys, timeline_md: "t", counts: noCounts, duration_ms: 1, ...extra });

describe("a refused import whose recording names someone else (finding 1)", () => {
  test("never deletes a key the live row still holds", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "ph1", { id: w.loud });
    const liveDom = "replays/s/ph1/dom/000000-live";
    const liveCarry = "replays/s/ph1/carry";
    await w.t.run(async (ctx) => {
      const row = (await ctx.db.query("replays").first())!;
      await ctx.db.patch(row._id, { user: { email: "someone@else.dev" }, dom_chunk_keys: [liveDom], import_rest: { gen: 1, next_blob: 1, blobs: 2, carry_key: liveCarry, updated_at: 1 } });
    });
    await w.flag(w.quiet);
    const out = await w.t.mutation(internal.replays.openImport, { source_id: mine.id, external_id: "ph1", user_id: String(w.quiet), held_keys: [liveDom, liveCarry, "replays/s/ph1/dom/000001-new"] });
    expect(out.opted_out).toBe(true);
    const row = (await w.rows())[0];
    expect(row.opted_out_at).toBeUndefined();
    expect(row.dom_chunk_keys).toEqual([liveDom]);
    expect(await keysOf(w)).toEqual(["replays/s/ph1/dom/000001-new"]);
  });
});

describe("a part of an import chain a drop overtook (finding 3)", () => {
  test("removes what it stored when the row is a stub, even with a generation that no longer matches", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "ph2", { id: w.quiet });
    await w.flag(w.quiet);
    await w.manifest(mine.key, "ph2", { id: w.quiet });
    const stub = (await w.rows())[0];
    expect(stub.opted_out_at).toBeDefined();
    const out = await w.t.mutation(internal.replays.saveImported, saveArgs(stub._id, ["replays/s/ph2/000001-a"], { expect_gen: 3, dom_chunk_keys: ["replays/s/ph2/dom/000001-b"], import_rest: { gen: 3, next_blob: 2, blobs: 5, carry_key: "replays/s/ph2/carry2", updated_at: 1 } }) as any);
    expect(out.saved).toBe(false);
    expect(await keysOf(w)).toEqual(expect.arrayContaining(["replays/s/ph2/000001-a", "replays/s/ph2/dom/000001-b", "replays/s/ph2/carry2"]));
  });

  test("keeps them when the row is live and only its generation moved on: they may be its own", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "ph3", { id: w.loud });
    const row = (await w.rows())[0];
    await w.t.run(async (ctx) => await ctx.db.patch(row._id, { chunk_keys: ["replays/s/ph3/000000-a"], import_rest: { gen: 2, next_blob: 1, blobs: 2, carry_key: "replays/s/ph3/carry", updated_at: 1 } }));
    const out = await w.t.mutation(internal.replays.saveImported, saveArgs(row._id, ["replays/s/ph3/000000-a"], { expect_gen: 1 }) as any);
    expect(out.saved).toBe(false);
    expect(await keysOf(w)).toEqual([]);
  });
});

/** Rows the database hands back, counted: what a transaction reads against Convex's per-mutation limit. */
function counting(db: any) {
  let n = 0;
  const seen = (r: unknown) => {
    n += Array.isArray(r) ? r.length : r ? 1 : 0;
    return r;
  };
  const chain = (q: any): any =>
    new Proxy(q, {
      get(target, prop) {
        const fn = target[prop];
        if (typeof fn !== "function") return fn;
        return (...a: unknown[]) => {
          const r = fn.apply(target, a);
          return prop === "take" || prop === "collect" || prop === "first" || prop === "unique" ? Promise.resolve(r).then(seen) : r && typeof r === "object" && !(r instanceof Promise) ? chain(r) : r;
        };
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (...a: unknown[]) => chain(target.query(...a));
      if (prop === "get") return async (...a: unknown[]) => seen(await target.get(...a));
      const fn = target[prop];
      return typeof fn === "function" ? fn.bind(target) : fn;
    },
  });
  return { db: wrapped, reads: () => n };
}

describe("a page of many groups (finding 2)", () => {
  test("charges each group's proof to the page, so it stays inside a read bound, and the chain still ends", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const user = { id: w.quiet, email: "quin@acme.dev" };
    const messages = Array.from({ length: 40 }, (_, i) => `lonely boom ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(i / 26)]}`);
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(messages.map((m) => errorFor(m, user))) });
    await w.t.run(async (ctx) => {
      for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined });
      // Other groups' transitions in the same hour: every proof reads past them.
      for (let i = 0; i < 150; i++) await ctx.db.insert("external_events", { source: "sdk", kind: "noise", title: `n${i}`, dedupe_key: `noise-${i}`, source_id: mine.id, created_at: Date.now() });
    });
    expect(await w.t.run(async (ctx) => (await ctx.db.query("event_groups").collect()).length)).toBe(40);
    await w.flag(w.quiet);
    const groups = () => w.t.run(async (ctx) => (await ctx.db.query("event_groups").collect()).length);
    const count = await w.t.run(async (ctx) => {
      const c = counting(ctx.db);
      const more = await purgeOptedOutPage({ db: c.db, scheduler: ctx.scheduler }, w.quiet, Date.now());
      return { reads: c.reads(), more };
    });
    expect(count.more).toBe(true);
    expect(count.reads).toBeLessThan(1500);
    const left = await groups();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(40);
    await w.drain(w.quiet);
    expect(await groups()).toBe(0);
  });

  test("a full read of occurrences reports a spent budget even when an odd one is left, so the next page is scheduled", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const user = { id: w.quiet, email: "quin@acme.dev" };
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(Array.from({ length: 60 }, (_, i) => errorFor(`shared odd ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(i / 26)]}`, user))) });
    // Occurrences whose groups are gone (older rows): only the samples are charged, 49 of them cost 98 of a budget of 99.
    await w.t.run(async (ctx) => {
      for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.delete(g._id);
    });
    const spent = await w.t.run(async (ctx) => await purgeSamples(ctx as any, w.quiet, null, 99));
    expect(spent).toBeGreaterThanOrEqual(99);
  });
});

describe("a group deleted for the person (finding 4)", () => {
  test("takes the source's counters down and its untasked signal, and leaves another group's signal", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify([errorFor("lonely one", { id: w.quiet, email: "quin@acme.dev" }), errorFor("kept one", { id: w.quiet, email: "quin@acme.dev" }), errorFor("kept one", { id: w.loud, email: "lou@acme.dev" })]) });
    const state = await w.t.run(async (ctx) => {
      for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined });
      const groups = await ctx.db.query("event_groups").collect();
      const lonely = groups.find((g) => g.title === "lonely one")!;
      const kept = groups.find((g) => g.title === "kept one")!;
      const stats = (await ctx.db.query("event_source_stats").withIndex("by_source", (q) => q.eq("source_id", mine.id)).first())!;
      await ctx.db.patch(stats._id, { group_counts: { open: 2, resolved: 0, ignored: 0 } });
      const signal = (g: typeof lonely) => ctx.db.insert("signals", { user_id: w.loud, workspace: `user:${w.loud}`, short_id: `sg-${g.short_id}`, source: "sdk:web", kind: "bug", fingerprint: g.fingerprint, title: g.title, subject: g.short_id, observed_at: 1, created_at: 1, attach: "new" } as any);
      await signal(lonely);
      await signal(kept);
      return { open: stats.groups_open, kept: kept.short_id };
    });
    expect(state.open).toBe(2);
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    const after = await w.t.run(async (ctx) => ({
      stats: (await ctx.db.query("event_source_stats").withIndex("by_source", (q) => q.eq("source_id", mine.id)).first())!,
      signals: (await ctx.db.query("signals").collect()).map((s) => s.subject),
      groups: (await ctx.db.query("event_groups").collect()).map((g) => g.title),
    }));
    expect(after.groups).toEqual(["kept one"]);
    expect(after.stats.groups_open).toBe(1);
    expect(after.stats.group_counts).toEqual({ open: 1, resolved: 0, ignored: 0 });
    expect(after.signals).toEqual([state.kept]);
  });
});

describe("the purge for people who opted out before it existed (finding 5)", () => {
  test("a dry run counts and schedules nothing, a real run schedules one purge per opted-out person, and a second run harms nothing", async () => {
    const w = await world();
    const third = await w.t.run(async (ctx) => await ctx.db.insert("users", { name: "Tess", email: "tess@acme.dev" } as any));
    await w.flag(w.quiet);
    await w.flag(third);
    const dry = await w.t.mutation(internal.ingest.backfillOptedOutPurge, {});
    expect(dry).toMatchObject({ dry_run: true, scanned: 3, opted_out: 2, scheduled: 0, done: true });
    expect(await w.purgeJobs()).toHaveLength(0);
    const real = await w.t.mutation(internal.ingest.backfillOptedOutPurge, { dry_run: false });
    expect(real).toMatchObject({ dry_run: false, opted_out: 2, scheduled: 2 });
    const people = () => w.purgeJobs().then((j) => j.map((x) => String((x.args[0] as any).user_id)).sort());
    expect(await people()).toEqual([String(w.quiet), String(third)].sort());
    await w.t.mutation(internal.ingest.backfillOptedOutPurge, { dry_run: false });
    expect(new Set(await people())).toEqual(new Set([String(w.quiet), String(third)]));
    await w.drain(w.quiet);
    expect(await w.rows()).toEqual([]);
  });

  test("with `auto` it schedules the next page from where this one stopped", async () => {
    const w = await world();
    await w.flag(w.quiet);
    await w.t.mutation(internal.ingest.backfillOptedOutPurge, { dry_run: false, auto: true, limit: 1 });
    const next = (await w.t.run(async (ctx) => await ctx.db.system.query("_scheduled_functions").collect())).filter((f) => f.name.includes("backfillOptedOutPurge"));
    expect(next).toHaveLength(1);
    expect(next[0].args[0]).toMatchObject({ dry_run: false, auto: true, limit: 1 });
    expect((next[0].args[0] as any).cursor).toBeDefined();
  });
});

describe("a recording dropped at the ingest door (finding 6)", () => {
  test("loses its moment, the judge's run on it and the stored body, though the stub names nobody", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "q1", { id: w.quiet });
    const shortId = (await w.rows())[0].short_id;
    await w.t.run(async (ctx) => {
      const judge = await ctx.db.insert("judges", { workspace: `user:${w.loud}`, source_id: mine.id, name: "j", version: "1", path: "j.md", moment_kind: "replay", model: "m", max_tokens: 1, projects: [], project_ids: [], mode: "live", prompt: "p", publisher_user_id: w.loud, published_at: 1 });
      const moment = await ctx.db.insert("moments", { workspace: `user:${w.loud}`, source_id: mine.id, short_id: "mo-q1", kind: "replay", subject: shortId, status: "ready", events: 1, first_event_at: 1, event_at: 1, due_at: 1, attempts: 0, body_key: "moments/q1-body", storage: "codecast", created_at: 1, updated_at: 1 });
      await ctx.db.insert("judge_runs", { workspace: `user:${w.loud}`, source_id: mine.id, judge_id: judge, judge: "j", judge_version: "1", moment_id: moment, moment_short_id: "mo-q1", mode: "live", status: "ok", expectations: [], findings: 0, model: "m", cost_usd: 0, at: 1 });
    });
    await w.flag(w.quiet);
    expect((await w.manifest(mine.key, "q1", { id: w.quiet })).status).toBe(202);
    expect((await w.rows())[0].user).toBeUndefined();
    const jobs = (await w.t.run(async (ctx) => await ctx.db.system.query("_scheduled_functions").collect())).filter((f) => f.name.includes("purgeRecordingMoments"));
    expect(jobs).toHaveLength(1);
    await w.t.mutation(internal.ingest.purgeRecordingMoments, jobs[0].args[0] as any);
    expect(await w.t.run(async (ctx) => ({ moments: await ctx.db.query("moments").collect(), runs: await ctx.db.query("judge_runs").collect() }))).toEqual({ moments: [], runs: [] });
    expect(await keysOf(w)).toContain("moments/q1-body");
  });
});
