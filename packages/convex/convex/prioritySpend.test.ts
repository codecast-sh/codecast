// What priority sessions spend (design doc pl-1202, Cost and limits; the cap
// went in ct-111523): a person's priority sessions and every session nested
// under them, counted per day in their timezone as usage folds into their day
// rows (priority_spend_hours). Nothing caps it: every wake goes in. `show`
// gives the owner the spend line. releaseCapHeld stays as a deploy alias for
// the wakes the old cap held. Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { enqueuePendingMessage } from "./pendingMessages";
import { foldUsage, recordUsageDays } from "./lib/usageDaily";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

const ADA = "cc_test_prispend_ada";
const BEA = "cc_test_prispend_bea";
const MODEL = "claude-opus-4-8"; // $25 per million output tokens
const HOUR = 3_600_000;
// Noon in Los Angeles on 2026-12-14; Ada's day there runs 08:00Z to 08:00Z the next day.
const NOON = Date.UTC(2026, 11, 14, 20);
const DAY_START = Date.UTC(2026, 11, 14, 8);
const DAY_END = Date.UTC(2026, 11, 15, 8);
/** Output tokens that cost `usd` on MODEL. */
const out = (usd: number) => usd * 40_000;

/**
 * Ada (timezone Los Angeles, priority_sessions on) and Bea in team Acme. pri-1
 * has its own session S, S has a worker W, and W a worker of its own WW; N is
 * an ordinary session of Ada's. Today (Ada's day) S spent $10 and W $6: $16.
 * A $30 turn of S at 23:00 the night before is yesterday in Los Angeles,
 * though it is today in UTC, and N's $50 is no priority session's.
 * Lifetime: S $60, W $10.
 */
async function world() {
  setSystemTime(new Date(NOON));
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", timezone: "America/Los_Angeles", experiments: ["priority_sessions"] });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOON, features: { priorities: true, chat: true } });
    for (const [u, token] of [[ada, ADA], [bea, BEA]] as const) {
      await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOON, last_used_at: NOON });
    }
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: `team:${acme}`, short_id: "pri-1", title: "Ship the beta", summary: "", status: "active", refs: [], ai_rank: 1,
      first_seen_at: NOON - 10 * 24 * HOUR, last_active_at: NOON, written_at: NOON, created_at: NOON, updated_at: NOON,
    });
    const conv = (short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: `uuid-${short_id}`, short_id, title: short_id, model: MODEL,
      started_at: NOON - 2 * 24 * HOUR, updated_at: NOON, message_count: 3, is_private: true, team_visibility: "private", status: "active",
      owner_device_id: "dev-host", ...fields,
    });
    const totals = (usd: number) => ({ usage_totals: { input: 0, output: out(usd), cache_read: 0, cache_write: 0, updated_at: NOON } });
    const s = await conv("jx7pri1", { priority_id: p1, persistent: true, ...totals(60) });
    await ctx.db.patch(p1, { session_id: s });
    const w = await conv("jx7wrk1", { parent_conversation_id: s, ...totals(10) });
    const ww = await conv("jx7wrk2", { parent_conversation_id: w });
    const n = await conv("jx7oth1");
    const channel = await ctx.db.insert("chat_channels", { team_id: acme, name: "general", created_by: ada, created_at: NOON } as any);
    return { ada, bea, acme, p1, s, w, ww, n, channel };
  });
  let inputs = 100;
  /** A turn of `usd` on `conv` at `at`, counted the way a synced transcript is, and folded into Ada's day rows. */
  const turn = (conv: Id<"conversations">, usd: number, at: number) => t.run(async (ctx: any) => {
    await recordUsageDays(ctx, await ctx.db.get(conv), [{ usage: { input_tokens: inputs++, output_tokens: out(usd) }, model: MODEL, timestamp: at }]);
    await foldUsage(ctx, conv);
  });
  await turn(ids.s, 10, NOON - HOUR);
  await turn(ids.w, 6, NOON - 2 * HOUR);
  await turn(ids.s, 30, DAY_START - HOUR);
  await turn(ids.n, 50, NOON - HOUR);
  /** A send into `conv` as `fields` says, through the one chokepoint every producer uses. */
  const send = (conv: Id<"conversations">, fields: Record<string, unknown> = {}): Promise<any> => t.run(async (ctx: any) => {
    const id = await enqueuePendingMessage(ctx, await ctx.db.get(conv), ids.ada, { content: "a wake", ...fields });
    return ctx.db.get(id);
  });
  const releases = (): Promise<any[]> => t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes("releaseCapHeld") && j.state.kind === "pending"));
  /** A wake the old cap held, as it parked one. */
  const held = (conv: Id<"conversations">, content = "a held wake"): Promise<Id<"pending_messages">> => t.run((ctx: any) => ctx.db.insert("pending_messages", {
    conversation_id: conv, from_user_id: ids.ada, owner_user_id: ids.ada, content, status: "held", created_at: NOON, retry_count: 0,
  }));
  const status = (id: Id<"pending_messages">): Promise<string> => t.run(async (ctx: any) => (await ctx.db.get(id)).status);
  /** Every row sent into `conv`, oldest first. */
  const rowsInto = (conv: Id<"conversations">): Promise<any[]> => t.run((ctx: any) =>
    ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv)).collect());
  return { t, ...ids, turn, send, releases, rowsInto, held, status };
}

describe("no cap holds a wake", () => {
  test("a machine wake into a priority session whose owner spent $500 today is delivered, not held", async () => {
    const w = await world();
    await w.turn(w.s, 484, NOON - HOUR / 2); // with the $16 already spent today: $500
    for (const fields of [{ origin: "scheduler" }, { from_conversation_id: w.w }]) expect((await w.send(w.s, fields)).status).toBe("pending");
    expect(await w.releases()).toHaveLength(0);
  });
});

describe("releaseCapHeld, the deploy alias for wakes the old cap held", () => {
  test("releases every held wake on the session that is not queued, even when the job names none, and wakes it", async () => {
    const w = await world();
    await w.turn(w.s, 484, NOON - HOUR / 2);
    const a = await w.held(w.s, "first");
    const b = await w.held(w.s, "second");
    const queued = await w.t.run((ctx: any) => ctx.db.insert("pending_messages", {
      conversation_id: w.s, from_user_id: w.ada, owner_user_id: w.ada, content: "for the turn's end", status: "held", queued: true, created_at: NOON, retry_count: 0,
    }));
    expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, { conversation_id: w.s, message_ids: [] })).toEqual({ released: 2 });
    expect([await w.status(a), await w.status(b), await w.status(queued)]).toEqual(["pending", "pending", "held"]);
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(w.s))).has_pending_messages).toBe(true);
    // Run again, it changes nothing.
    expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, { conversation_id: w.s, message_ids: [a] })).toEqual({ released: 0 });
  });

  test("drops the wakes it names on a session that ended, was killed or replaced, or whose priority sleeps", async () => {
    const gone: Array<(w: Awaited<ReturnType<typeof world>>) => Promise<unknown>> = [
      (w) => w.t.run((ctx: any) => ctx.db.patch(w.s, { ended_at: NOON + HOUR })),
      (w) => w.t.run((ctx: any) => ctx.db.patch(w.s, { inbox_killed_at: NOON + HOUR })),
      (w) => w.t.run((ctx: any) => ctx.db.patch(w.p1, { session_id: w.n })),
      (w) => w.t.run((ctx: any) => ctx.db.patch(w.p1, { status: "set_aside" })),
      (w) => w.t.run((ctx: any) => ctx.db.patch(w.p1, { snoozed_until: NOON + 7 * 24 * HOUR })),
    ];
    for (const make of gone) {
      const w = await world();
      const a = await w.held(w.s);
      await make(w);
      expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, { conversation_id: w.s, message_ids: [a] })).toEqual({ released: 0, dropped: 1 });
      expect(await w.status(a)).toBe("cancelled");
    }
  });
});

describe("chat lines into a session that is no priority's are as they were", () => {
  // `human` (a person typed into the session) takes down the session's pinned
  // state, among much else; a chat line is not that, priority sessions or not.
  test("her mention and her thread reply leave the session's pin standing, and are not marked typed", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.n, { thread_state: "Waiting on Ada for the copy", thread_state_status: "blocked", thread_state_at: NOON }));
    const as = w.t.withIdentity({ subject: w.ada });
    await as.mutation(api.chat.sendMessage, { channel_id: w.channel, content: "@jx7oth1 the copy is in the doc" });
    const root = await as.mutation(api.chat.sendMessage, { channel_id: w.channel, content: "Which headline?", origin: "agent", origin_session_id: String(w.n) });
    await as.mutation(api.chat.sendMessage, { channel_id: w.channel, thread_root_id: root.message_id, content: "the second one" });
    const rows = await w.rowsInto(w.n);
    for (const text of ["the copy is in the doc", "the second one"]) {
      const row = rows.find((r) => r.content.includes(text));
      expect(row?.status).toBe("pending");
      expect(row?.human).toBeUndefined();
    }
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(w.n))).thread_state).toBe("Waiting on Ada for the copy");
  });
});

describe("show's spend line", () => {
  test("its owner reads its session's spend in all, and their priority sessions today, with no cap", async () => {
    const w = await world();
    const got = await w.t.query((api as any).priorities.cliShow, { api_token: ADA, short_id: "pri-1" });
    const spend = got.spend;
    // Today: S $10 + W $6; the $30 the night before is yesterday, and N's $50 no priority session's. In all: S $60 + W $10.
    expect(spend.session_total_usd).toBeCloseTo(70, 2);
    expect(spend.today_usd).toBeCloseTo(16, 2);
    // The deploy alias for CLIs that read a cap: a placeholder no day reaches.
    expect(spend.cap_usd).toBe(1_000_000);
  });

  test("nobody but its owner is sent it", async () => {
    const w = await world();
    // Bea can read pri-1 (its session is listed to the team), and is sent its detail without the spend line.
    await w.t.run((ctx: any) => ctx.db.patch(w.s, { is_private: false, team_visibility: "full" }));
    const got = await w.t.query((api as any).priorities.cliShow, { api_token: BEA, short_id: "pri-1" });
    expect(got.error).toBeUndefined();
    expect(got.short_id).toBe("pri-1");
    expect(got.spend).toBeUndefined();
  });
});
