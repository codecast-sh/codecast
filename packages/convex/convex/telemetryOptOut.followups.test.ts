// What the review of the opt-out's recording drop asked for next (the drop in lib/replayWrites.ts dropOptedOutReplay):
// each case here fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { dropOptedOutReplay } from "./lib/replayWrites";
import { storedCore } from "./lib/replayReads";
import { REPLAY_LIMITS } from "@codecast/shared/contracts/replay";
import { replayIssues } from "@codecast/shared/replay";
import { world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the drop and the chunk route", () => {
  test("a chunk whose held copy is being checked when the drop lands is signed no upload URL", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "r1", { id: w.quiet });
    const first = (await (await w.chunk(mine.key, "r1", 0, "a")).json()).key as string;
    const held = first.split("/").pop()!;
    let dropped = false;
    // The route asks the bucket whether the held chunk landed: the person's opt-out reaches the manifest meanwhile.
    globalThis.fetch = (async (url: any, init?: any) => {
      if (init?.method === "HEAD" && String(url).includes(held)) {
        await w.flag(w.quiet);
        await w.t.run(async (ctx) => await dropOptedOutReplay(ctx as any, (await ctx.db.get(mine.id))!, "r1", Date.now(), String(w.quiet)));
        dropped = true;
      }
      return new Response(null, { status: 404 });
    }) as any;
    const res = await w.chunk(mine.key, "r1", 0, "b");
    expect(dropped).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ upload_url: null });
  });

  test("a drop clears the DOM chunks too, as two delete jobs a signed-URL lifetime apart, and the list total stays exact", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "l0", { id: w.loud });
    await w.manifest(mine.key, "q0", { id: w.quiet });
    const events = (await (await w.chunk(mine.key, "q0", 0, "a")).json()).key as string;
    const dom = (await (await w.chunk(mine.key, "q0", 0, "b", "dom")).json()).key as string;
    expect((await w.as(w.loud).query(api.replays.browse, { workspace: "personal" } as any)).total).toBe(2);
    await w.flag(w.quiet);
    expect((await w.manifest(mine.key, "q0", { id: w.quiet })).status).toBe(202);
    const jobs = (await w.deleteJobs()).sort((a, b) => a.scheduledTime - b.scheduledTime);
    expect(jobs).toHaveLength(2);
    for (const j of jobs) expect((j.args[0] as any).keys.sort()).toEqual([dom, events].sort());
    expect(jobs[1].scheduledTime - jobs[0].scheduledTime).toBeGreaterThanOrEqual(REPLAY_LIMITS.signed_url_ttl_s * 1000);
    expect((await w.as(w.loud).query(api.replays.browse, { workspace: "personal" } as any)).total).toBe(1);
  });

  test("a drop that names a different person than the recording's own clears nothing", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "r1", { id: w.loud });
    const chunk = (await (await w.chunk(mine.key, "r1", 0, "a")).json()).key as string;
    await w.flag(w.quiet);
    expect((await w.manifest(mine.key, "r1", { id: w.quiet })).status).toBe(202);
    const [row] = await w.rows();
    expect(row.opted_out_at).toBeUndefined();
    expect(row.user).toMatchObject({ id: String(w.loud) });
    expect(row.chunk_keys).toEqual([chunk]);
    expect(await w.deleteJobs()).toEqual([]);
    expect((await w.as(w.loud).query(api.replays.browse, { workspace: "personal" } as any)).total).toBe(1);
  });
});

describe("a recording filed after the drop", () => {
  const broken = [
    { type: "nav", t: 0, url: "https://app.acme.com/orders/9" },
    { type: "network", t: 50, method: "POST", url: "https://api.acme.com/orders/9/pay", status: 500, ms: 120 },
    { type: "console", t: 60, level: "error", message: "Payment failed for order 77" },
  ] as any[];

  test("an assembly already running files no issue on the stub", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    await w.manifest(mine.key, "r1", { id: w.quiet });
    const [stub] = await w.rows();
    expect(typeof stub.opted_out_at).toBe("number");
    const out = await w.t.mutation(internal.ingest.applyReplayIssues, { replay_id: stub._id, issues_json: JSON.stringify(replayIssues(broken)) });
    expect(out).toEqual({ groups: 0, transitions: 0 });
    expect(await w.t.run(async (ctx) => await ctx.db.query("event_groups").collect())).toEqual([]);
    expect(((await w.rows())[0] as any).group_ids).toEqual([]);
  });
});

describe("a stub that is a source's first row", () => {
  test("starts the source's tallies, so the list reads them and not the row scan", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    await w.manifest(mine.key, "q0", { id: w.quiet });
    const started = await w.t.run(async (ctx) => (await ctx.db.get(mine.id))!.replay_tally_at);
    expect(typeof started).toBe("number");
    await w.manifest(mine.key, "l0", { id: w.loud });
    const out = await w.as(w.loud).query(api.replays.browse, { workspace: "personal", source: "web", people: true } as any);
    expect(out.total).toBe(1);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("replay_tallies").collect()).reduce((n, r) => n + r.n, 0))).toBe(1);
  });

  test("and a stub already left there before does not hold the first real recording back", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    await w.manifest(mine.key, "q0", { id: w.quiet });
    await w.t.run(async (ctx) => await ctx.db.patch(mine.id, { replay_tally_at: undefined }));
    await w.manifest(mine.key, "l0", { id: w.loud });
    expect(typeof (await w.t.run(async (ctx) => (await ctx.db.get(mine.id))!.replay_tally_at))).toBe("number");
  });
});

describe("what counts a source's recordings", () => {
  test("neither the stored-recordings status nor the remove-source preview counts a stub", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "l0", { id: w.loud });
    await w.flag(w.quiet);
    await w.manifest(mine.key, "q0", { id: w.quiet });
    const live = (await w.rows()).find((r) => r.external_id === "l0")!;
    const stored = await w.t.run(async (ctx) => await storedCore(ctx as any, `user:${w.loud}`, mine.id));
    expect(stored).toEqual({ count: 1, oldest_at: live.started_at, newest_at: live.started_at });
    const preview = await w.as(w.loud).query(api.ingest.removeSourcePreview, { workspace: "personal", source: "web" } as any);
    expect(preview.replays).toEqual({ n: 1, capped: false });
  });

  test("a source holding only stubs reports no recordings", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    await w.manifest(mine.key, "q0", { id: w.quiet });
    expect(await w.t.run(async (ctx) => await storedCore(ctx as any, `user:${w.loud}`, mine.id))).toMatchObject({ oldest_at: null, newest_at: null });
    expect((await w.as(w.loud).query(api.ingest.removeSourcePreview, { workspace: "personal", source: "web" } as any)).replays.n).toBe(0);
  });
});

describe("a vendor import", () => {
  const events = [{ type: "nav", t: 0, url: "https://app.test/" }];

  test("of an opted-out person opens no recording, stores nothing and fills no stub", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    const puts: string[] = [];
    globalThis.fetch = (async (url: any, init?: any) => {
      if (init?.method === "PUT") puts.push(String(url));
      return new Response(null, { status: 200 });
    }) as any;
    const out = await w.t.action(internal.replays.importExternal, { source_id: mine.id, provider: "posthog", external_id: "v1", events, user: { id: String(w.quiet), email: "Quin@acme.dev" } } as any);
    expect(out).toMatchObject({ saved: false, chunks: 0 });
    expect(puts).toEqual([]);
    const [row] = await w.rows();
    expect(row).toMatchObject({ external_id: "v1", workspace: "opted-out", chunk_keys: [] });
    expect(row.user).toBeUndefined();
    expect(row.timeline_at).toBeUndefined();
  });

  test("of a recording already dropped opens nothing, even when the vendor names no person this time", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    await w.manifest(mine.key, "v1", { id: w.quiet });
    const [stub] = await w.rows();
    const opened = await w.t.mutation(internal.replays.openImport, { source_id: mine.id, external_id: "v1" });
    expect(opened).toMatchObject({ replay_id: stub._id, opted_out: true });
    const saved = await w.t.mutation(internal.replays.saveImported, {
      replay_id: stub._id,
      provider: "posthog",
      chunk_keys: ["replays/s/v1/000000-aaa"],
      timeline_md: "Quin clicked Pay",
      counts: { clicks: 3, errors: 0, failed_requests: 0 },
      duration_ms: 60_000,
      user: { id: String(w.quiet) },
    });
    expect(saved).toEqual({ saved: false });
    const [after] = await w.rows();
    expect(after).toEqual(stub);
    expect(await w.t.run(async (ctx) => await ctx.db.query("replay_timelines").collect())).toEqual([]);
    expect(await w.t.run(async (ctx) => await ctx.db.query("replay_tallies").collect())).toEqual([]);
  });

  test("of anyone else opens a recording as before", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.flag(w.quiet);
    const opened = await w.t.mutation(internal.replays.openImport, { source_id: mine.id, external_id: "v2", user_id: String(w.loud) });
    expect(opened.opted_out).toBeUndefined();
    expect((await w.rows()).map((r) => [r.external_id, r.opted_out_at])).toEqual([["v2", undefined]]);
  });
});
