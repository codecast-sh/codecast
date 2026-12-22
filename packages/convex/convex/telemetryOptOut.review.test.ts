// The review of the opt-out's stored-data delete (lib/optOutPurge.ts, lib/optOutGroups.ts, lib/optOutMoments.ts and the
// import door in lib/replayWrites.ts): each case fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { scopeTallies } from "./lib/replayTallies";
import { storedCore } from "./lib/replayReads";
import { dropOptedOutReplay, REPLAYS_NEW_PER_HOUR } from "./lib/replayWrites";
import { takeFromWindow } from "./ipRateLimit";
import { GROUP_USERS_MAX } from "./lib/groupWrite";
import { importVendorRecording } from "./sources/vendorReplay";
import { world } from "./telemetryOptOut.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** An error item as the web sink sends it: signed in with an id, an email and a name. */
const err = (message: string, user: { id: string; email?: string; name?: string }) => ({ type: "error", message, at: Date.now(), user });

async function posthogWorld() {
  const w = await world();
  const mine = await w.sourceOf(w.loud);
  await w.t.run(async (ctx) => await ctx.db.patch(mine.id, { provider: "posthog" }));
  const puts: string[] = [];
  const del = globalThis.fetch;
  globalThis.fetch = (async (url: any, init?: any) => {
    if (init?.method === "PUT") {
      puts.push(new URL(String(url)).pathname.replace("/codecast-replays/", ""));
      return new Response(null, { status: 200 });
    }
    return await del(url, init);
  }) as any;
  const ctx = { runQuery: (f: any, a: any) => w.t.query(f, a), runAction: (f: any, a: any) => w.t.action(f, a), runMutation: (f: any, a: any) => w.t.mutation(f, a) };
  // A page the recorder captured: a full snapshot, so the import keeps a DOM capture beside the stream.
  const rrweb = [
    { type: 4, timestamp: 1_000, data: { href: "https://shop.test/cart", width: 800, height: 600 } },
    { type: 2, timestamp: 1_001, data: { node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "p", attributes: {}, childNodes: [] }] } } },
    { type: 3, timestamp: 1_500, data: { source: 2, positions: [{ id: 2, x: 1, y: 2, timeOffset: 0 }] } },
  ];
  return { ...w, mine, puts, ctx, rrweb };
}

describe("a vendor import of an opted-out person (finding 1)", () => {
  test("the DOM capture the import stored ahead of the refusal goes to the bucket delete, and the stub reads as imported", async () => {
    const w = await posthogWorld();
    await w.flag(w.quiet);
    let reads = 0;
    const read = async () => (reads++, { events: w.rrweb, truncated: false, user: { id: String(w.quiet), email: "quin@acme.dev" } });
    const input = { source_id: w.mine.id, provider: "posthog" as const, external_id: "ph1" };
    const out = await importVendorRecording(w.ctx as any, input, read);
    expect(out.imported).toBe(false);
    const dom = w.puts.filter((p) => p.includes("/dom/"));
    expect(dom).toHaveLength(1);
    expect((await w.deleteJobs()).flatMap((j) => (j.args[0] as any).keys)).toEqual(expect.arrayContaining(dom));
    expect((await w.rows()).map((r) => [r.external_id, r.opted_out_at !== undefined, r.chunk_keys.length])).toEqual([["ph1", true, 0]]);
    // A backfill pass and a second open find it imported, and read nothing again from the vendor.
    const known = await w.t.query(internal.replays.importedReplays, { source_id: w.mine.id, external_ids: ["ph1"] });
    expect(known.ph1).toMatchObject({ imported: true, opted_out: true });
    const puts = w.puts.length;
    await importVendorRecording(w.ctx as any, input, read, { rest: true });
    await importVendorRecording(w.ctx as any, input, read, { force: true });
    expect(reads).toBe(1);
    expect(w.puts.length).toBe(puts);
  });

  test("a save a drop overtook removes what it brought", async () => {
    const w = await posthogWorld();
    await w.manifest(w.mine.key, "ph2", { id: w.quiet });
    await w.flag(w.quiet);
    await w.manifest(w.mine.key, "ph2", { id: w.quiet });
    const stub = (await w.rows())[0];
    expect(stub.opted_out_at).toBeDefined();
    const saved = await w.t.mutation(internal.replays.saveImported, {
      replay_id: stub._id,
      provider: "posthog",
      chunk_keys: ["replays/s/ph2/000000-aaa"],
      dom_chunk_keys: ["replays/s/ph2/dom/000000-bbb"],
      read_to: { next_blob: 1, blobs: 2, carry_key: "replays/s/ph2/carry", at: 1 },
      timeline_md: "t",
      counts: { clicks: 0, errors: 0, failed_requests: 0 },
      duration_ms: 1,
    } as any);
    expect(saved.saved).toBe(false);
    expect((await w.deleteJobs()).flatMap((j) => (j.args[0] as any).keys)).toEqual(expect.arrayContaining(["replays/s/ph2/000000-aaa", "replays/s/ph2/dom/000000-bbb", "replays/s/ph2/carry"]));
  });
});

describe("an import when the source's window of new recordings is full (finding 4)", () => {
  test("is still refused, leaving a stub and no recording naming the person", async () => {
    const w = await posthogWorld();
    await w.flag(w.quiet);
    await w.t.run(async (ctx) => {
      await takeFromWindow(ctx.db, `replay-new:${w.mine.id}`, REPLAYS_NEW_PER_HOUR, 3600_000, REPLAYS_NEW_PER_HOUR);
    });
    const out = await w.t.action(internal.replays.importExternal, { source_id: w.mine.id, provider: "posthog", external_id: "ph3", events: w.rrweb, user: { id: String(w.quiet), email: "quin@acme.dev" } } as any);
    expect(out.saved).toBe(false);
    const rows = await w.rows();
    expect(rows.map((r) => [r.external_id, r.opted_out_at !== undefined, r.user])).toEqual([["ph3", true, undefined]]);
    expect(w.puts).toEqual([]);
  });
});

describe("the stub", () => {
  test("keeps where the recording stood in the list, instead of becoming the newest row", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const at = Date.now() - 5 * 86_400_000;
    await w.t.run(async (ctx) => {
      await ctx.db.insert("replays", { workspace: `user:${w.loud}`, source_id: mine.id, short_id: "rp-x", provider: "sdk", external_id: "old", started_at: at, user: { id: String(w.quiet) }, counts: { clicks: 0, errors: 0, failed_requests: 0 }, group_ids: [], chunk_keys: [], created_at: at, updated_at: at });
    });
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    expect((await w.rows()).map((r) => [r.external_id, r.opted_out_at !== undefined, r.started_at])).toEqual([["old", true, at]]);
  });

  test("each reader that skips stubs sees past a pile of them: the tally start, the tally scan, the stored range and the removal preview", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const base = { workspace: "opted-out", source_id: mine.id, provider: "sdk" as const, opted_out_at: 1, counts: { clicks: 0, errors: 0, failed_requests: 0 }, group_ids: [], chunk_keys: [], created_at: 1, updated_at: 1 };
    // More stubs than the preview takes (1001), half of them older than any live recording and half newer.
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 1100; i++) await ctx.db.insert("replays", { ...base, short_id: `rp-s${i}`, external_id: `s${i}`, started_at: i < 550 ? 1 + i : Date.now() + 1_000_000 + i });
    });
    const scope = `user:${w.loud}`;
    // Only stubs: the source holds no recording, so its tallies are whole already (scopeTallies) and its first recording starts them (startTalliesIfEmpty).
    expect(await w.t.run(async (ctx) => await scopeTallies(ctx as any, scope, mine.id))).toEqual([]);
    expect((await w.t.run(async (ctx) => await ctx.db.get(mine.id)))!.replay_tally_at).toBeUndefined();
    await w.manifest(mine.key, "live", { id: w.loud });
    expect((await w.t.run(async (ctx) => await ctx.db.get(mine.id)))!.replay_tally_at).toBeDefined();
    const live = (await w.rows()).find((r) => r.external_id === "live")!;
    const stored = await w.t.run(async (ctx) => await storedCore(ctx as any, scope, mine.id));
    expect([stored.oldest_at, stored.newest_at]).toEqual([live.started_at, live.started_at]);
    const preview = await w.as(w.loud).query(api.ingest.removeSourcePreview, { workspace: "personal", source: "web" } as any);
    expect(preview.replays).toEqual({ n: 1, capped: false });
  });
});

describe("a duplicate row for one recording (finding 7)", () => {
  test("a stub found first does not leave the person's own row behind", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const base = { source_id: mine.id, provider: "sdk" as const, external_id: "dup", counts: { clicks: 0, errors: 0, failed_requests: 0 }, group_ids: [], chunk_keys: [], created_at: 1, updated_at: 1 };
    await w.t.run(async (ctx) => {
      await ctx.db.insert("replays", { ...base, workspace: "opted-out", short_id: "rp-a", started_at: 1, opted_out_at: 1 });
      await ctx.db.insert("replays", { ...base, workspace: `user:${w.loud}`, short_id: "rp-b", started_at: 2, user: { id: String(w.quiet) } });
    });
    await w.flag(w.quiet);
    await w.t.mutation(internal.ingest.purgeOptedOut, { user_id: w.quiet });
    const left = await w.t.run(async (ctx) => await ctx.db.query("replays").withIndex("by_user_started", (q) => q.eq("user.id", String(w.quiet))).collect());
    expect(left).toEqual([]);
  });
});

describe("a drop that names someone only by email (finding 8)", () => {
  test("leaves the recording alone", async () => {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "e1", { id: w.loud });
    await w.t.run(async (ctx) => {
      const row = (await ctx.db.query("replays").first())!;
      await ctx.db.patch(row._id, { user: { email: "someone@else.dev" } });
    });
    await w.flag(w.quiet);
    await w.t.run(async (ctx) => await dropOptedOutReplay(ctx as any, (await ctx.db.get(mine.id))!, "e1", Date.now(), String(w.quiet)));
    expect((await w.rows())[0].opted_out_at).toBeUndefined();
  });
});

describe("errors and the people counted", () => {
  async function counted() {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    const apply = (source: typeof mine, items: unknown[]) => w.t.mutation(internal.ingest.applyBatch, { source_id: source.id, items_json: JSON.stringify(items) });
    const groups = () => w.t.run(async (ctx) => await ctx.db.query("event_groups").collect());
    const aliases = () => w.t.run(async (ctx) => (await ctx.db.query("event_group_users").collect()).map((a) => [String(a.group_id), a.user_key] as const));
    /** A group's promotion has settled (the run files nothing for a lone error): without this a new group still waits on one, and is never deleted. */
    const settle = () => w.t.run(async (ctx) => { for (const g of await ctx.db.query("event_groups").collect()) await ctx.db.patch(g._id, { promotion_due: undefined }); });
    return { ...w, mine, apply, groups, aliases, settle };
  }
  const quin = (w: { quiet: any }, name = "Quin Q") => ({ id: String(w.quiet), email: "Quin@acme.dev", name });

  test("the name alias goes with the id and email, in a group that stays", async () => {
    const w = await counted();
    await w.apply(w.mine, [err("shared boom", quin(w)), err("shared boom", { id: String(w.loud), email: "lou@acme.dev", name: "Lou L" })]);
    expect((await w.aliases()).map((a) => a[1]).sort()).toEqual(["lou l", "lou@acme.dev", String(w.loud), String(w.quiet), "quin q", "quin@acme.dev"].sort());
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    expect((await w.aliases()).map((a) => a[1]).sort()).toEqual(["lou l", "lou@acme.dev", String(w.loud)].sort());
    expect((await w.groups())[0].users).toBe(1);
  });

  test("an end user of another team with the same email keeps their alias, group and count", async () => {
    const w = await counted();
    const other = await w.t.run(async (ctx) => await ctx.db.insert("users", { name: "Olga", email: "olga@other.dev" } as any));
    const theirs = await w.sourceOf(other);
    await w.apply(w.mine, [err("both hit this", quin(w)), err("both hit this", { id: String(w.loud), email: "lou@acme.dev" })]);
    await w.apply(theirs, [err("their own error", { id: "end-user-7", email: "quin@acme.dev" })]);
    const before = (await w.groups()).find((g) => g.title === "their own error")!;
    expect(before.users).toBe(1);
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    const after = (await w.groups()).find((g) => g.title === "their own error")!;
    expect(after.users).toBe(1);
    expect((await w.aliases()).filter((a) => a[0] === String(after._id)).map((a) => a[1]).sort()).toEqual(["end-user-7", "quin@acme.dev"]);
  });

  test("an alias in a group no sample of theirs reaches is found by their id, with their other aliases there only", async () => {
    const w = await counted();
    await w.apply(w.mine, [err("old and shared", quin(w, "Quin")), err("old and shared", { id: String(w.loud) })]);
    await w.t.run(async (ctx) => {
      for (const s of await ctx.db.query("event_samples").collect()) if (s.user?.id === String(w.quiet)) await ctx.db.delete(s._id);
    });
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    expect((await w.aliases()).map((a) => a[1])).toEqual([String(w.loud)]);
    expect((await w.groups())[0].users).toBe(1);
  });

  test("a group at the people cap keeps its count, which no longer says how many it holds", async () => {
    const w = await counted();
    await w.apply(w.mine, [err("huge", quin(w)), err("huge", { id: String(w.loud) })]);
    await w.t.run(async (ctx) => {
      const g = (await ctx.db.query("event_groups").first())!;
      await ctx.db.patch(g._id, { users: GROUP_USERS_MAX });
    });
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    expect((await w.groups())[0].users).toBe(GROUP_USERS_MAX);
  });

  test("a group only they hit is deleted with its samples, aliases, tally, transitions and the recording's link", async () => {
    const w = await counted();
    await w.manifest(w.mine.key, "rec1", { id: w.quiet });
    await w.apply(w.mine, [{ ...err("lonely boom", quin(w)), replay_id: "rec1" }, err("kept boom", quin(w)), err("kept boom", { id: String(w.loud) })]);
    await w.settle();
    expect((await w.groups()).map((g) => g.title).sort()).toEqual(["kept boom", "lonely boom"]);
    const lonely = (await w.groups()).find((g) => g.title === "lonely boom")!;
    expect((await w.rows())[0].group_ids).toContain(lonely._id);
    expect((await w.t.run(async (ctx) => await ctx.db.query("external_events").collect())).some((e) => e.group_id === lonely._id)).toBe(true);
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    expect((await w.groups()).map((g) => g.title)).toEqual(["kept boom"]);
    const left = await w.t.run(async (ctx) => ({
      samples: (await ctx.db.query("event_samples").collect()).map((s) => String(s.group_id)),
      aliases: (await ctx.db.query("event_group_users").collect()).map((a) => String(a.group_id)),
      transitions: (await ctx.db.query("external_events").collect()).filter((e) => e.group_id === lonely._id),
    }));
    const keptId = String((await w.groups())[0]._id);
    expect(left.samples.every((g) => g === keptId)).toBe(true);
    expect(left.aliases.every((g) => g === keptId)).toBe(true);
    expect(left.transitions).toEqual([]);
    expect((await w.rows()).every((r) => !r.group_ids.includes(lonely._id))).toBe(true);
  });

  test("a group stays unless it is provably theirs alone: a filed external issue, a pending promotion, an occurrence without a kept sample, or another person's alias", async () => {
    const w = await counted();
    await w.apply(w.mine, ["pending promo", "externally filed", "more than kept", "someone else's alias"].map((m) => err(m, quin(w))));
    await w.settle();
    await w.apply(w.mine, [err("pending promo again", quin(w))]);
    await w.t.run(async (ctx) => {
      const by = async (title: string) => (await ctx.db.query("event_groups").collect()).find((g) => g.title === title)!;
      await ctx.db.patch((await by("externally filed"))._id, { external: { provider: "github", id: "7" } });
      await ctx.db.patch((await by("more than kept"))._id, { count: 3 });
      await ctx.db.insert("event_group_users", { group_id: (await by("someone else's alias"))._id, user_key: "stranger-id", at: 1 });
    });
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    expect((await w.groups()).map((g) => g.title).sort()).toEqual(["externally filed", "more than kept", "pending promo again", "someone else's alias"]);
    expect((await w.t.run(async (ctx) => await ctx.db.query("event_samples").collect())).filter((s) => s.user?.id === String(w.quiet))).toEqual([]);
  });

  test("a shared group whose people count had drifted to zero is not mistaken for an empty one", async () => {
    const w = await counted();
    await w.apply(w.mine, [err("shared drift", quin(w)), err("shared drift", { id: String(w.loud) })]);
    await w.settle();
    await w.t.run(async (ctx) => await ctx.db.patch((await ctx.db.query("event_groups").first())!._id, { users: 0, count: 2 }));
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    const g = await w.groups();
    expect(g).toHaveLength(1);
    expect(g[0].users).toBe(0);
    expect((await w.aliases()).map((a) => a[1])).toEqual([String(w.loud)]);
  });
});

describe("moments made from a purged recording (finding 6)", () => {
  async function momentsWorld() {
    const w = await world();
    const mine = await w.sourceOf(w.loud);
    await w.manifest(mine.key, "q1", { id: w.quiet });
    await w.manifest(mine.key, "l1", { id: w.loud });
    const [q, l] = [(await w.rows()).find((r) => r.external_id === "q1")!, (await w.rows()).find((r) => r.external_id === "l1")!];
    const made = await w.t.run(async (ctx) => {
      const judge = await ctx.db.insert("judges", { workspace: `user:${w.loud}`, source_id: mine.id, name: "j", version: "1", path: "j.md", moment_kind: "replay", model: "m", max_tokens: 1, projects: [], project_ids: [], mode: "live", prompt: "p", publisher_user_id: w.loud, published_at: 1 });
      const moment = (row: typeof q, body: string) =>
        ctx.db.insert("moments", { workspace: `user:${w.loud}`, source_id: mine.id, short_id: `mo-${row.short_id}`, kind: "replay", subject: row.short_id, status: "ready", events: 1, first_event_at: 1, event_at: 1, due_at: 1, attempts: 0, body_key: body, storage: "codecast", created_at: 1, updated_at: 1 });
      const out: Record<string, any> = {};
      for (const [name, row] of [["q", q], ["l", l]] as const) {
        const id = await moment(row, `moments/${name}-body`);
        const run = await ctx.db.insert("judge_runs", { workspace: `user:${w.loud}`, source_id: mine.id, judge_id: judge, judge: "j", judge_version: "1", moment_id: id, moment_short_id: `mo-${row.short_id}`, mode: "live", status: "ok", expectations: [], findings: 0, model: "m", cost_usd: 0, at: 1 });
        const review = await ctx.db.insert("agent_reviews", { workspace: `user:${w.loud}`, source_id: mine.id, judge_id: judge, judge: "j", judge_version: "1", moment_id: id, moment_short_id: `mo-${row.short_id}`, subject: row.short_id, short_id: `rv-${name}`, status: "done", attempts: 1, transcript_key: `moments/${name}-transcript`, created_at: 1, updated_at: 1 });
        out[name] = { id, run, review };
      }
      return out;
    });
    return { ...w, mine, made };
  }

  test("the moment, its judge runs, agent reviews and stored bodies go with the recording, and another person's stay", async () => {
    const w = await momentsWorld();
    await w.flag(w.quiet);
    await w.drain(w.quiet);
    const left = await w.t.run(async (ctx) => ({
      moments: (await ctx.db.query("moments").collect()).map((m) => m.short_id),
      runs: (await ctx.db.query("judge_runs").collect()).length,
      reviews: (await ctx.db.query("agent_reviews").collect()).map((r) => r.short_id),
    }));
    expect(left.moments).toHaveLength(1);
    expect(left.moments[0]).not.toBe(`mo-${(await w.rows()).find((r) => r.external_id === "q1")!.short_id}`);
    expect(left.runs).toBe(1);
    expect(left.reviews).toEqual(["rv-l"]);
    const keys = (await w.deleteJobs()).flatMap((j) => (j.args[0] as any).keys);
    expect(keys).toEqual(expect.arrayContaining(["moments/q-body", "moments/q-transcript"]));
    expect(keys).not.toContain("moments/l-body");
  });
});
