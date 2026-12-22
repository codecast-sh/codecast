// Turning the telemetry opt-out on deletes what the server already holds of that person (lib/optOutPurge.ts): their
// daemon logs, recordings and error occurrences, a bounded page per scheduled mutation, with the tallies kept true.
import { afterEach, describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { PURGE_BUDGET } from "./lib/optOutPurge";
import { REPLAY_LIMITS } from "@codecast/shared/contracts/replay";
import { errorFor, words, world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const log = (user_id: any, i: number) => ({ user_id, level: "error" as const, message: `line ${i}`, timestamp: i });

describe("the setter", () => {
  test("turning it on schedules the delete once, and turning it off or on again schedules nothing", async () => {
    const { quiet, optOut, purgeJobs } = await world();
    await optOut(quiet);
    expect(await purgeJobs()).toHaveLength(1);
    await optOut(quiet);
    expect(await purgeJobs()).toHaveLength(1);
    await optOut(quiet, false);
    expect(await purgeJobs()).toHaveLength(1);
    await optOut(quiet);
    expect(await purgeJobs()).toHaveLength(2);
  });
});

describe("daemon logs", () => {
  test("go in pages, and nobody else's stay put", async () => {
    const { t, quiet, loud, flag, drain } = await world();
    const count = PURGE_BUDGET * 2 + 30;
    await t.run(async (ctx) => {
      for (let i = 0; i < count; i++) await ctx.db.insert("daemon_logs", log(quiet, i));
      for (let i = 0; i < 12; i++) await ctx.db.insert("daemon_logs", log(loud, i));
    });
    await flag(quiet);
    await t.mutation(internal.ingest.purgeOptedOut, { user_id: quiet });
    const left = (await t.run(async (ctx) => await ctx.db.query("daemon_logs").collect())).filter((l) => l.user_id === quiet).length;
    expect(left).toBe(count - PURGE_BUDGET);
    const pages = await drain(quiet);
    expect(pages).toBeGreaterThanOrEqual(2);
    const all = await t.run(async (ctx) => await ctx.db.query("daemon_logs").collect());
    expect(all.filter((l) => l.user_id === quiet)).toEqual([]);
    expect(all.filter((l) => l.user_id === loud)).toHaveLength(12);
  });
});

describe("recordings", () => {
  async function recorded(quietCount: number) {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    // The person recorded while the setting was off: each has a chunk, a DOM chunk, a timeline and an import state.
    const keys: string[] = [];
    for (let i = 0; i < quietCount; i++) {
      await w.manifest(mine.key, `q${i}`, { id: w.quiet, email: "Quin@acme.dev" });
      const events = await (await w.chunk(mine.key, `q${i}`, 0, "a")).json();
      const dom = await (await w.chunk(mine.key, `q${i}`, 0, "b", "dom")).json();
      keys.push(events.key, dom.key);
    }
    await w.manifest(mine.key, "l0", { id: w.loud, email: "lou@acme.dev" });
    const loudChunk = (await (await w.chunk(mine.key, "l0", 0, "c")).json()).key as string;
    await w.t.run(async (ctx) => {
      for (const row of await ctx.db.query("replays").collect()) {
        await ctx.db.insert("replay_timelines", { replay_id: row._id, timeline_md: `timeline of ${row.external_id}`, updated_at: 1 });
        if (row.external_id === "q0") await ctx.db.patch(row._id, { import_rest: { gen: 1, next_blob: 1, blobs: 3, carry_key: "replays/carry/q0", updated_at: 1 } });
      }
    });
    keys.push("replays/carry/q0");
    return { ...w, mine, keys, loudChunk };
  }

  test("every recording of the person becomes a bare stub in pages, with its chunks, DOM chunks, import state and timeline removed", async () => {
    const w = await recorded(23);
    const { t, quiet, loud, flag, drain, rows, deleteJobs, deleted } = w;
    await flag(quiet);
    await t.mutation(internal.ingest.purgeOptedOut, { user_id: quiet });
    // One page handles a budget's worth of recordings (a recording costs more than a log line), not all of them.
    expect((await rows()).filter((r) => r.opted_out_at !== undefined).length).toBe(PURGE_BUDGET / 10);
    expect(await drain(quiet)).toBeGreaterThanOrEqual(2);

    const after = await rows();
    const stubs = after.filter((r) => r.opted_out_at !== undefined);
    expect(stubs).toHaveLength(23);
    for (const s of stubs) {
      expect(s).toMatchObject({ workspace: "opted-out", chunk_keys: [] });
      expect(s.user).toBeUndefined();
      expect(s.url).toBeUndefined();
      expect(s.dom_chunk_keys).toBeUndefined();
      expect(s.import_rest).toBeUndefined();
    }
    const timelines = await t.run(async (ctx) => await ctx.db.query("replay_timelines").collect());
    expect(timelines.map((x) => x.timeline_md)).toEqual(["timeline of l0"]);
    // The other person's recording is exactly as it was.
    const theirs = after.find((r) => r.external_id === "l0")!;
    expect(theirs.opted_out_at).toBeUndefined();
    expect(theirs.user).toMatchObject({ id: String(loud) });
    expect(theirs.chunk_keys).toEqual([w.loudChunk]);

    // Every key the person's rows named is handed to the bucket delete, and the delete reaches the bucket.
    const jobs = await deleteJobs();
    const queued = new Set(jobs.flatMap((j) => (j.args[0] as any).keys as string[]));
    expect([...queued].sort()).toEqual([...w.keys].sort());
    expect(queued.has(w.loudChunk)).toBe(false);
    for (const j of jobs) await t.action(internal.replays.deleteChunks, j.args[0] as any);
    expect(new Set(deleted)).toEqual(new Set(w.keys));
  });

  test("the list total and the person tallies are exact afterwards, and nothing else's tally moves", async () => {
    const w = await recorded(12);
    const { t, quiet, loud, as, flag, drain, mine } = w;
    const browse = () => as(loud).query(api.replays.browse, { workspace: "personal", people: true } as any);
    expect((await browse()).total).toBe(13);
    await flag(quiet);
    await drain(quiet);
    const out = await browse();
    expect(out.total).toBe(1);
    expect(out.people.map((p: any) => ({ key: p.key, sessions: p.sessions }))).toEqual([{ key: "lou@acme.dev", sessions: 1 }]);
    const tallies = await t.run(async (ctx) => (await ctx.db.query("replay_tallies").collect()).filter((r) => r.source_id === mine.id));
    expect(tallies.reduce((n, r) => n + r.n, 0)).toBe(1);
    expect(tallies.every((r) => r.person_key !== "quin@acme.dev")).toBe(true);
    // A recount from the rows says the same.
    const recount = await t.query(internal.replayTallies.rebuildPage, { source_id: mine.id, cursor: null });
    expect(recount.sums.reduce((n: number, s: any) => n + s.n, 0)).toBe(1);
  });

  test("a recording whose source is gone is deleted with its chunks", async () => {
    const w = await recorded(1);
    const { t, quiet, flag, drain, rows, mine, deleteJobs } = w;
    await t.run(async (ctx) => {
      await ctx.db.delete(mine.id);
    });
    await flag(quiet);
    await drain(quiet);
    expect((await rows()).map((r) => r.external_id)).toEqual(["l0"]);
    expect((await deleteJobs()).flatMap((j) => (j.args[0] as any).keys)).toEqual(expect.arrayContaining(w.keys));
  });

  test("a chunk signed after the purge gets no upload URL, since the stub stays", async () => {
    const w = await recorded(2);
    const { quiet, flag, drain, chunk, mine } = w;
    await flag(quiet);
    await drain(quiet);
    expect(await (await chunk(mine.key, "q0", 5, "f")).json()).toMatchObject({ upload_url: null });
    expect(REPLAY_LIMITS.signed_url_ttl_s).toBeGreaterThan(0);
  });
});

describe("error reports", () => {
  async function reported() {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const apply = (items: unknown[]) => w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify(items) });
    // Each person alone in some groups, both of them in the shared ones.
    const alone = words(70, "only quin");
    const shared = words(5, "shared");
    const louOnly = words(4, "only lou");
    await apply([...alone, ...shared].map((m) => errorFor(m, { id: w.quiet, email: "Quin@acme.dev" })));
    await apply([...louOnly, ...shared].map((m) => errorFor(m, { id: w.loud, email: "lou@acme.dev" })));
    const groups = () => w.t.run(async (ctx) => await ctx.db.query("event_groups").collect());
    const samples = () => w.t.run(async (ctx) => await ctx.db.query("event_samples").collect());
    const aliases = () => w.t.run(async (ctx) => await ctx.db.query("event_group_users").collect());
    // A group's tally holds its live counts ahead of the row.
    const liveOf = async (g: Awaited<ReturnType<typeof groups>>[number]) => {
      const tally = await w.t.run(async (ctx) => await ctx.db.query("event_group_tallies").withIndex("by_group", (q) => q.eq("group_id", g._id)).first());
      return tally ? { ...g, ...JSON.parse(tally.fields_json) } : g;
    };
    return { ...w, mine, groups, samples, aliases, alone, shared, louOnly, liveOf };
  }

  test("the occurrences that name the person go in pages, with the group counts of samples and people kept true", async () => {
    const w = await reported();
    const { quiet, loud, flag, drain, groups, samples, aliases, liveOf } = w;
    expect((await samples()).filter((s) => s.user?.id === String(quiet))).toHaveLength(75);
    const sharedBefore = await Promise.all((await groups()).filter((g) => w.shared.includes(g.title)).map(liveOf));
    expect(sharedBefore.map((g) => g.users)).toEqual([2, 2, 2, 2, 2]);
    await flag(quiet);
    expect(await drain(quiet)).toBeGreaterThanOrEqual(2);

    const left = await samples();
    expect(left.filter((s) => s.user?.id === String(quiet))).toEqual([]);
    expect(left).toHaveLength(9);
    expect(left.every((s) => s.user?.id === String(loud))).toBe(true);
    // The people counted: Quin's id and email are gone from every group, Lou's stay, and each count says so.
    const keys = (await aliases()).map((a) => a.user_key);
    expect(keys.some((k) => k.includes("quin"))).toBe(false);
    expect(keys.filter((k) => k === String(loud).toLowerCase())).toHaveLength(9);
    const all = await groups();
    expect(all).toHaveLength(79);
    const byTitle = new Map(await Promise.all(all.map(async (g) => [g.title, await liveOf(g)] as const)));
    for (const title of [...w.shared, ...w.louOnly]) expect(byTitle.get(title)!.users).toBe(1);
    for (const title of w.alone) expect(byTitle.get(title)!.users).toBe(0);
    // The kept samples of each group say what its sample_count says.
    for (const g of all) expect((await liveOf(g)).sample_count).toBe(left.filter((s) => s.group_id === g._id).length);
    // The occurrence counts name nobody and stay.
    expect(all.reduce((c, g) => c + g.count, 0)).toBeGreaterThanOrEqual(79);
  });
});

describe("turning it off again", () => {
  test("stops a run in the middle, keeps what is left, and a later opt-in finishes it", async () => {
    const { t, quiet, flag, optOut, purgeJobs } = await world();
    await t.run(async (ctx) => {
      for (let i = 0; i < PURGE_BUDGET * 3; i++) await ctx.db.insert("daemon_logs", log(quiet, i));
    });
    const left = () => t.run(async (ctx) => (await ctx.db.query("daemon_logs").collect()).length);
    await flag(quiet);
    await t.mutation(internal.ingest.purgeOptedOut, { user_id: quiet });
    expect(await left()).toBe(PURGE_BUDGET * 2);
    await flag(quiet, false);
    const queued = (await purgeJobs()).length;
    await t.mutation(internal.ingest.purgeOptedOut, { user_id: quiet });
    expect(await left()).toBe(PURGE_BUDGET * 2);
    expect((await purgeJobs()).length).toBe(queued);
    // Turning it on again schedules a new run, which the scheduler carries page by page to the end.
    await optOut(quiet);
    expect((await purgeJobs()).length).toBe(queued + 1);
    for (let i = 0; i < 100 && (await left()) > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await left()).toBe(0);
  });
});

describe("a second run", () => {
  test("finds nothing, changes nothing and schedules nothing", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "q0", { id: w.quiet });
    await w.manifest(mine.key, "l0", { id: w.loud });
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 30; i++) await ctx.db.insert("daemon_logs", log(w.quiet, i));
      await ctx.db.insert("daemon_logs", log(w.loud, 1));
    });
    await w.t.mutation(internal.ingest.applyBatch, { source_id: mine.id, items_json: JSON.stringify([errorFor("boom here", { id: w.quiet }), errorFor("boom here", { id: w.loud })]) });
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    const snap = () => w.t.run(async (ctx) => JSON.stringify([await ctx.db.query("replays").collect(), await ctx.db.query("daemon_logs").collect(), await ctx.db.query("event_samples").collect(), await ctx.db.query("event_group_users").collect(), await ctx.db.query("event_groups").collect(), await ctx.db.query("replay_tallies").collect(), await ctx.db.query("event_sources").collect()]));
    const first = await snap();
    const jobs = (await w.purgeJobs()).length;
    const deletes = (await w.deleteJobs()).length;
    expect(await w.drain(w.quiet)).toBe(1);
    expect(await snap()).toBe(first);
    expect((await w.deleteJobs()).length).toBe(deletes);
    expect((await w.purgeJobs()).length).toBe(jobs);
  });
});
