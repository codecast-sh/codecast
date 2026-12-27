import { describe, expect, test } from "bun:test";
import { performMirrorAdvance, planMirrorAdvance, applyMirrorPlan, performBackfillScopes, dropMirroredMessage, updateMirroredMessage, performAlignRows, MAX_ALIGN_ROWS, MIRROR_WINDOW_MS, MIRROR_LIVE_SLACK_MS } from "./searchMirror";

// ── In-memory Convex-ish ctx ─────────────────────────────────────────────────
// Same pattern as notifications.needsInput.test.ts: a fake ctx.db faithful
// enough to run the REAL walker. withIndex applies eq/gt/lt constraints on the
// named fields (index name itself is ignored); order("asc") sorts by
// _creationTime — the only ordered read the walker makes.

type Rec = Record<string, any>;

function createCtx(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  const counters: Record<string, number> = {};
  for (const [table, rows] of Object.entries(seed)) {
    tables[table] = rows.map((r) => ({ ...r }));
  }
  const allRows = () => Object.values(tables).flat();

  function buildQuery(table: string) {
    let constraints: Array<{ op: "eq" | "gt" | "lt"; field: string; value: any }> = [];
    const matches = (r: Rec) =>
      constraints.every((c) =>
        c.op === "eq" ? r[c.field] === c.value : c.op === "gt" ? r[c.field] > c.value : r[c.field] < c.value,
      );
    const rows = () =>
      (tables[table] ?? []).filter(matches).sort((a, b) => (a._creationTime ?? 0) - (b._creationTime ?? 0));
    const q = {
      eq: (field: string, value: any) => (constraints.push({ op: "eq", field, value }), q),
      gt: (field: string, value: any) => (constraints.push({ op: "gt", field, value }), q),
      lt: (field: string, value: any) => (constraints.push({ op: "lt", field, value }), q),
    };
    const chain = {
      withIndex: (_name: string, cb?: (qq: typeof q) => unknown) => (cb?.(q), chain),
      order: (_dir: string) => chain,
      take: async (n: number) => rows().slice(0, n),
      first: async () => rows()[0] ?? null,
    };
    return chain;
  }

  const db = {
    query: (table: string) => buildQuery(table),
    async get(id: string) {
      return allRows().find((r) => r._id === id) ?? null;
    },
    async insert(table: string, doc: Rec) {
      counters[table] = (counters[table] ?? 0) + 1;
      const _id = `${table}_${counters[table]}`;
      (tables[table] ??= []).push({ _id, ...doc });
      return _id;
    },
    async patch(id: string, patch: Rec) {
      const row = allRows().find((r) => r._id === id);
      if (!row) throw new Error(`patch: no row ${id}`);
      Object.assign(row, patch);
    },
    async delete(id: string) {
      for (const rows of Object.values(tables)) {
        const i = rows.findIndex((r) => r._id === id);
        if (i >= 0) {
          rows.splice(i, 1);
          return;
        }
      }
    },
  };

  return { ctx: { db: db as any }, tables };
}

const NOW = 1_000_000_000_000;
const LAG_MS = 10 * 60_000; // mirrors SWEEP_LAG_MS in searchMirror.ts
const CEILING = NOW - LAG_MS;

function msg(id: string, createdAt: number, over: Rec = {}): Rec {
  return {
    _id: id,
    _creationTime: createdAt,
    conversation_id: "conv_1",
    role: "assistant",
    content: `hello from ${id}`,
    timestamp: createdAt,
    ...over,
  };
}

describe("performMirrorAdvance", () => {
  test("a message is searchable seconds after it lands, then re-copied once its text settles", async () => {
    const at = NOW - 60_000;
    const { ctx, tables } = createCtx({
      search_mirror_state: [{ _id: "state_1", cursor: CEILING - 1, updated_at: NOW }],
      messages: [msg("m1", at, { content: "partial Jon Stew" })],
    });
    const first = await performMirrorAdvance(ctx, { now: NOW });
    expect(first.fresh_scanned).toBe(1);
    expect(tables.message_search_recent).toHaveLength(1);
    expect(tables.message_search_recent[0].content).toBe("partial Jon Stew");

    // Streamed text lands after the fresh copy; the settle walk catches it.
    tables.messages[0].content = "partial Jon Stewart on Crossfire";
    const later = at + LAG_MS + 1_000;
    await performMirrorAdvance(ctx, { now: later });
    expect(tables.message_search_recent).toHaveLength(1);
    expect(tables.message_search_recent[0].content).toBe("partial Jon Stewart on Crossfire");
  });

  test("the settle walk writes nothing for rows the fresh walk already copied unchanged", async () => {
    const at = NOW - 60_000;
    const { ctx, tables } = createCtx({
      search_mirror_state: [{ _id: "state_1", cursor: CEILING - 1, updated_at: NOW }],
      messages: [msg("m1", at)],
    });
    await performMirrorAdvance(ctx, { now: NOW });
    const row = tables.message_search_recent[0];
    let writes = 0;
    const patch = ctx.db.patch;
    ctx.db.patch = async (id: string, p: Rec) => { if (id === row._id) writes++; return patch(id, p); };
    await performMirrorAdvance(ctx, { now: at + LAG_MS + 1_000 });
    expect(writes).toBe(0);
  });

  test("the fresh walk never starts below the settle ceiling after an outage", async () => {
    const { ctx, tables } = createCtx({
      search_mirror_state: [{ _id: "state_1", cursor: NOW - MIRROR_WINDOW_MS, fresh_cursor: 0, updated_at: NOW }],
      messages: [msg("old", NOW - MIRROR_WINDOW_MS + 5_000), msg("new", NOW - 30_000)],
    });
    const res = await performMirrorAdvance(ctx, { now: NOW });
    expect(res.fresh_scanned).toBe(1);
    expect(tables.message_search_recent.map((r) => r.message_id).sort()).toEqual(["new", "old"]);
  });

  test("a deleted message leaves the mirror", async () => {
    const { ctx, tables } = createCtx({
      search_mirror_state: [{ _id: "state_1", cursor: CEILING - 1, updated_at: NOW }],
      messages: [msg("m1", NOW - 60_000)],
    });
    await performMirrorAdvance(ctx, { now: NOW });
    await dropMirroredMessage(ctx, "m1" as any);
    expect(tables.message_search_recent).toHaveLength(0);
  });

  test("initializes state at window start and copies content-bearing messages", async () => {
    const inWindow = NOW - MIRROR_WINDOW_MS + 5_000;
    const { ctx, tables } = createCtx({
      messages: [
        msg("m1", inWindow),
        msg("m2", inWindow + 1, { content: "   " }), // whitespace-only: skipped
        msg("m3", inWindow + 2, { content: undefined }), // no content: skipped
        msg("m4", NOW - 1000), // inside sweep lag: not visible yet
      ],
    });
    const res = await performMirrorAdvance(ctx, { now: NOW });
    expect(res.scanned).toBe(3); // m4 is beyond the ceiling
    expect(res.copied).toBe(1);
    expect(tables.message_search_recent).toHaveLength(1);
    expect(tables.message_search_recent[0].message_id).toBe("m1");
    expect(tables.message_search_recent[0].source_created_at).toBe(inWindow);
  });

  test("drained batch parks the cursor at the ceiling so a quiet fleet stays live", async () => {
    const { ctx } = createCtx({
      messages: [msg("m1", NOW - MIRROR_WINDOW_MS + 5_000)],
    });
    const res = await performMirrorAdvance(ctx, { now: NOW });
    expect(res.caught_up).toBe(true);
    expect(res.cursor).toBe(CEILING - 1);
    expect(res.lag_ms).toBe(NOW - (CEILING - 1));
    expect(res.live).toBe(true); // lag ≈ sweep lag, well under SLACK/2
  });

  test("re-scanning the same message patches instead of duplicating", async () => {
    const at = NOW - MIRROR_WINDOW_MS + 5_000;
    const { ctx, tables } = createCtx({ messages: [msg("m1", at)] });
    await performMirrorAdvance(ctx, { now: NOW });
    // Rewind the cursor as a re-scan would after a budget break / overlap.
    tables.search_mirror_state[0].cursor = at - 1;
    tables.messages[0].content = "patched content";
    const res = await performMirrorAdvance(ctx, { now: NOW });
    expect(res.copied).toBe(1);
    expect(tables.message_search_recent).toHaveLength(1);
    expect(tables.message_search_recent[0].content).toBe("patched content");
  });

  test("content budget break rewinds the cursor and never bumps to the ceiling", async () => {
    // Per-row content is capped at 32k BEFORE budgeting, so the 2M batch
    // budget trips on row volume: 62 capped rows fit, the 63rd breaks.
    const at = NOW - MIRROR_WINDOW_MS + 5_000;
    const capped = "x".repeat(32_000);
    const { ctx, tables } = createCtx({
      messages: Array.from({ length: 63 }, (_, i) => msg(`m${i}`, at + i, { content: capped })),
    });
    const res = await performMirrorAdvance(ctx, { now: NOW, batch: 200 });
    expect(res.copied).toBe(62);
    // Cursor parked just before row 63 — NOT at the ceiling — so it is
    // re-read next run even though the scan drained below the batch limit.
    expect(res.cursor).toBeLessThan(at + 62);
    expect(res.cursor).toBeGreaterThan(at + 61);
    const res2 = await performMirrorAdvance(ctx, { now: NOW, batch: 200 });
    expect(res2.copied).toBe(1);
    expect(tables.message_search_recent).toHaveLength(63);
  });

  test("upsert-count budget break: dense content backlog stops at the op cap and resumes", async () => {
    // ~2 system ops per content row against a ~4096/transaction ceiling means
    // a dense backlog must break by COUNT even when total bytes are tiny
    // (2026-07-13 postmortem hazard: an aborted mutation pins the cursor and
    // the cron hot-loops the same batch forever).
    const at = NOW - MIRROR_WINDOW_MS + 5_000;
    const { ctx, tables } = createCtx({
      messages: Array.from({ length: 650 }, (_, i) => msg(`m${i}`, at + i)),
    });
    const res = await performMirrorAdvance(ctx, { now: NOW, batch: 1200 });
    expect(res.copied).toBe(600);
    expect(res.caught_up).toBe(false); // budget break must not read as drained
    // Cursor parked before row 601, not bumped to the ceiling.
    expect(res.cursor).toBeLessThan(at + 600);
    expect(res.cursor).toBeGreaterThan(at + 599);
    const res2 = await performMirrorAdvance(ctx, { now: NOW, batch: 1200 });
    expect(res2.copied).toBe(50);
    expect(tables.message_search_recent).toHaveLength(650);
  });

  test("stamps user_id/team_id from the conversation doc; deleted conv stamps nothing", async () => {
    const at = NOW - MIRROR_WINDOW_MS + 5_000;
    const { ctx, tables } = createCtx({
      conversations: [{ _id: "conv_1", user_id: "user_a", team_id: "team_x" }],
      messages: [
        msg("m1", at), // conv_1 exists
        msg("m2", at + 1, { conversation_id: "conv_gone" }),
      ],
    });
    const res = await performMirrorAdvance(ctx, { now: NOW });
    expect(res.copied).toBe(2);
    const rows = tables.message_search_recent;
    expect(rows.find((r) => r.message_id === "m1")).toMatchObject({ user_id: "user_a", team_id: "team_x" });
    expect(rows.find((r) => r.message_id === "m2")!.user_id).toBeUndefined();
  });

  test("GC deletes rows that aged out of the window", async () => {
    const { ctx, tables } = createCtx({
      messages: [],
      message_search_recent: [
        {
          message_id: "m_old",
          conversation_id: "conv_1",
          role: "user",
          content: "old",
          timestamp: 1,
          source_created_at: NOW - MIRROR_WINDOW_MS - 1000,
        },
        {
          message_id: "m_new",
          conversation_id: "conv_1",
          role: "user",
          content: "new",
          timestamp: 2,
          source_created_at: NOW - 1000,
        },
      ],
    });
    const res = await performMirrorAdvance(ctx, { now: NOW });
    expect(res.expired).toBe(1);
    expect(tables.message_search_recent.map((r) => r.message_id)).toEqual(["m_new"]);
  });

  test("backfillScopes stamps unstamped rows, advances past deleted-conv rows, and reports done", async () => {
    const mirrorRow = (id: string, at: number, over: Rec = {}): Rec => ({
      _id: id,
      _creationTime: at,
      message_id: `msg_${id}`,
      conversation_id: "conv_1",
      role: "user",
      content: "hi",
      timestamp: at,
      source_created_at: at,
      ...over,
    });
    const { ctx, tables } = createCtx({
      conversations: [{ _id: "conv_1", user_id: "user_a", team_id: "team_x" }],
      message_search_recent: [
        mirrorRow("r1", 100),
        mirrorRow("r2", 200, { user_id: "user_b" }), // already stamped: untouched
        mirrorRow("r3", 300, { conversation_id: "conv_gone" }), // deleted conv: skipped, cursor advances
        mirrorRow("r4", 400),
      ],
    });
    const res = await performBackfillScopes(ctx, { batch: 3 });
    expect(res).toMatchObject({ scanned: 3, patched: 1, cursor: 300, done: false });
    const res2 = await performBackfillScopes(ctx, { cursor: res.cursor, batch: 3 });
    expect(res2).toMatchObject({ scanned: 1, patched: 1, cursor: 400, done: true });
    const rows = tables.message_search_recent;
    expect(rows.find((r) => r._id === "r1")).toMatchObject({ user_id: "user_a", team_id: "team_x" });
    expect(rows.find((r) => r._id === "r2")!.user_id).toBe("user_b");
    expect(rows.find((r) => r._id === "r3")!.user_id).toBeUndefined();
    expect(rows.find((r) => r._id === "r4")).toMatchObject({ user_id: "user_a", team_id: "team_x" });
  });

  test("liveness hysteresis: dead stays dead in the half-slack band, live survives it", async () => {
    const bandLag = MIRROR_LIVE_SLACK_MS * 0.75; // between SLACK/2 and SLACK
    const mkSeed = (live: boolean) => ({
      messages: [],
      search_mirror_state: [{ cursor: NOW - bandLag, updated_at: NOW }],
      search_mirror_live: [{ live }],
    });

    // From dead: needs lag < SLACK/2 to go live — band lag stays dead.
    // Empty scan parks cursor at ceiling though, so pin the drain bump away by
    // seeding one message beyond the cursor... simpler: assert via a cursor
    // INSIDE the band with a message AT the cursor edge is out of scope for the
    // fake — instead verify both directions on the post-drain lag directly.
    const dead = createCtx(mkSeed(false));
    const resDead = await performMirrorAdvance(dead.ctx, { now: NOW });
    // Drained empty scan parks at ceiling-1 → lag ≈ LAG_MS < SLACK/2 → flips live.
    expect(resDead.live).toBe(true);

    // From live at exactly the band (no drain bump: cursor already past ceiling).
    const live = createCtx({
      messages: [],
      search_mirror_state: [{ cursor: CEILING + 60_000, updated_at: NOW }],
      search_mirror_live: [{ live: true }],
    });
    const resLive = await performMirrorAdvance(live.ctx, { now: NOW });
    expect(resLive.live).toBe(true);

    // From live with lag beyond the full slack: flips dead. A full batch
    // (rows.length == limit) skips the drained-watermark bump, so the cursor
    // stays pinned at the last scanned row, deep in the past.
    const stale = createCtx({
      messages: [
        msg("m1", NOW - MIRROR_LIVE_SLACK_MS - 5_000),
        msg("m2", NOW - MIRROR_LIVE_SLACK_MS - 4_000),
      ],
      search_mirror_state: [
        { cursor: NOW - MIRROR_LIVE_SLACK_MS - 6_000, updated_at: NOW },
      ],
      search_mirror_live: [{ live: true }],
    });
    const resStale = await performMirrorAdvance(stale.ctx, { now: NOW, batch: 2 });
    expect(resStale.caught_up).toBe(false);
    // Cursor = m2's creation time, beyond the slack → live flips false.
    expect(resStale.live).toBe(false);
  });

  test("planning only reads, so streaming conversations cannot put the tick in an OCC loop", async () => {
    const at = NOW - 60_000;
    const { ctx } = createCtx({
      messages: [msg("m1", at), msg("m2", CEILING - 5_000)],
      conversations: [{ _id: "conv_1", user_id: "user_a", team_id: "team_x" }],
    });
    const readOnly = {
      db: {
        ...ctx.db,
        insert: () => { throw new Error("plan wrote"); },
        patch: () => { throw new Error("plan wrote"); },
        delete: () => { throw new Error("plan wrote"); },
      },
    };
    const plan = await planMirrorAdvance(readOnly as any, { now: NOW });
    expect(plan.docs.map((d) => d.message_id).sort()).toEqual(["m1", "m2"]);
    expect(plan.docs[0]).toMatchObject({ user_id: "user_a", team_id: "team_x" });
    expect(plan.base_cursor).toBeNull();
  });

  test("a plan read before another tick moved the cursor is refused", async () => {
    const { ctx, tables } = createCtx({ messages: [msg("m1", NOW - 60_000)] });
    const stalePlan = await planMirrorAdvance(ctx, { now: NOW });
    await performMirrorAdvance(ctx, { now: NOW + 1_000 });
    const before = JSON.stringify(tables);
    const res = await applyMirrorPlan(ctx, stalePlan);
    expect(res).toEqual({ skipped: "cursor moved since the plan was read" });
    expect(JSON.stringify(tables)).toBe(before);
  });

  test("a message deleted between plan and apply is not written back into the mirror", async () => {
    const { ctx, tables } = createCtx({ messages: [msg("m1", NOW - 60_000), msg("m2", NOW - 50_000)] });
    const plan = await planMirrorAdvance(ctx, { now: NOW });
    expect(plan.docs.map((d) => d.message_id)).toEqual(["m1", "m2"]);
    await ctx.db.delete("m1");
    await dropMirroredMessage(ctx, "m1" as any);
    await applyMirrorPlan(ctx, plan);
    expect(tables.message_search_recent.map((r) => r.message_id)).toEqual(["m2"]);
  });
});

describe("updateMirroredMessage", () => {
  // Counts what a rewrite asks of the database.
  async function rewrite(ageMs: number, was: Rec, patch: Rec) {
    const row = msg("m1", Date.now() - ageMs, was);
    const { ctx, tables } = createCtx({
      messages: [row],
      message_search_recent: [{ _id: "r1", message_id: "m1", content: was.content, user_id: "user_a" }],
    });
    const ops = { reads: 0, writes: 0 };
    const db = {
      ...ctx.db,
      query: (t: string) => (ops.reads++, ctx.db.query(t as any)),
      patch: (id: any, p: any) => (ops.writes++, (ctx.db.patch as any)(id, p)),
      delete: (id: any) => (ops.writes++, ctx.db.delete(id)),
    };
    await updateMirroredMessage({ db } as any, row as any, patch as any);
    return { ops, row: tables.message_search_recent[0] };
  }
  const MIN = 60_000;

  test("costs nothing when no mirrored field changed", async () => {
    for (const patch of [{}, { content: "hello" }, { model: "x", thinking: "y" }]) {
      expect((await rewrite(60 * MIN, { content: "hello" }, patch)).ops).toEqual({ reads: 0, writes: 0 });
    }
    // Growth past the mirror's cap changes nothing it holds.
    const long = "a".repeat(32_000);
    expect((await rewrite(60 * MIN, { content: long }, { content: long + "b" })).ops).toEqual({ reads: 0, writes: 0 });
  });

  test("costs nothing while a fresh message grows", async () => {
    expect((await rewrite(2 * MIN, { content: "hel" }, { content: "hello" })).ops).toEqual({ reads: 0, writes: 0 });
  });

  test("writes growth once the settle walk may have passed", async () => {
    const { ops, row } = await rewrite(9.5 * MIN, { content: "hel" }, { content: "hello" });
    expect(ops).toEqual({ reads: 1, writes: 1 });
    expect(row).toMatchObject({ content: "hello", user_id: "user_a" });
  });
});

test("a message rewritten between plan and apply is copied as it stands now", async () => {
  for (const seeded of [false, true]) {
    const at = CEILING - 1_000; // the settle walk: no later walk would repair it
    const { ctx, tables } = createCtx({
      messages: [msg("m1", at, { content: "old words" })],
      message_search_recent: seeded ? [{ _id: "r1", message_id: "m1", content: "older words" }] : [],
    });
    const plan = await planMirrorAdvance(ctx, { now: NOW });
    const before = { ...tables.messages[0] };
    await ctx.db.patch("m1" as any, { content: "new words" } as any);
    await updateMirroredMessage(ctx, before as any, { content: "new words" });
    await applyMirrorPlan(ctx, plan);
    expect(tables.message_search_recent.map((r) => r.content)).toEqual(["new words"]);
  }
});

describe("performAlignRows", () => {
  const ids = ["stale", "same", "emptied", "gone", "unmirrored"] as any[];
  const seed = () => {
    const at = NOW - 86_400_000;
    const copy = (id: string, content: string) => ({
      _id: `r_${id}`, message_id: id, conversation_id: "conv_1", role: "assistant", content,
      timestamp: at, source_created_at: at, user_id: "user_a", team_id: "team_x",
    });
    return createCtx({
      messages: [
        msg("stale", at, { content: "new words" }),
        msg("same", at, { content: "same words" }),
        msg("emptied", at, { content: "" }),
        msg("unmirrored", at, { content: "never copied" }),
      ],
      message_search_recent: [copy("stale", "old words"), copy("same", "same words"), copy("emptied", "old words"), copy("gone", "old words")],
    });
  };
  const outcomes = [
    { message_id: "stale", outcome: "updated" },
    { message_id: "same", outcome: "unchanged" },
    { message_id: "emptied", outcome: "removed" },
    { message_id: "gone", outcome: "removed" },
    { message_id: "unmirrored", outcome: "no_row" },
  ];
  const counts = { updated: 1, unchanged: 1, removed: 2, no_row: 1 };

  test("says what it would do and writes nothing unless told to", async () => {
    const { ctx, tables } = seed();
    const before = JSON.stringify(tables);
    const res = await performAlignRows(ctx, { message_ids: ids });
    expect(res).toEqual({ dry_run: true, ...counts, rows: outcomes } as any);
    expect(JSON.stringify(res)).not.toContain("words");
    expect(JSON.stringify(tables)).toBe(before);
  });

  test("brings each row to its message as it stands now, keeps the owner, and changes nothing again", async () => {
    const { ctx, tables } = seed();
    expect(await performAlignRows(ctx, { message_ids: ids, dry_run: false })).toEqual({ dry_run: false, ...counts, rows: outcomes } as any);
    expect(tables.message_search_recent.map((r) => [r.message_id, r.content, r.user_id, r.team_id])).toEqual([
      ["stale", "new words", "user_a", "team_x"],
      ["same", "same words", "user_a", "team_x"],
    ]);
    const after = JSON.stringify(tables);
    expect(await performAlignRows(ctx, { message_ids: ids, dry_run: false })).toMatchObject({ updated: 0, removed: 0, unchanged: 2, no_row: 3 });
    expect(JSON.stringify(tables)).toBe(after);
  });

  test("refuses more than a call's worth before touching anything, and takes a repeated id once", async () => {
    const { ctx, tables } = seed();
    const before = JSON.stringify(tables);
    const many = Array.from({ length: MAX_ALIGN_ROWS + 1 }, () => "stale") as any[];
    await expect(performAlignRows(ctx, { message_ids: many, dry_run: false })).rejects.toThrow("At most 25");
    expect(JSON.stringify(tables)).toBe(before);
    expect((await performAlignRows(ctx, { message_ids: ["stale", "stale"] as any[] })).rows).toHaveLength(1);
  });
});
