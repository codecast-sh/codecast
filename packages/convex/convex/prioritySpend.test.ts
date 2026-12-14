// The priority-session spend cap (ct-110187, design doc pl-1202 Cost and
// limits): a person's priority sessions and their workers spend at most
// PRIORITY_SESSION_DAILY_CAP_USD a day in their timezone; past it a machine
// wake into a priority session waits for their next day, while their own
// words go straight in and other sessions are never held. `show` gives the
// owner the spend line. Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { enqueuePendingMessage } from "./pendingMessages";
import { PRIORITY_SESSION_DAILY_CAP_USD } from "./lib/prioritySpend";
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
 * has its own session S and S has a worker W; N is an ordinary session of
 * Ada's. Today (Ada's day) S spent $10, in one turn stored as two rows, and W
 * $6: $16. A $30 turn of S at 23:00 the night before is yesterday in Los
 * Angeles, though it is today in UTC. Lifetime: S $60, W $10.
 */
async function world() {
  setSystemTime(new Date(NOON));
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", timezone: "America/Los_Angeles", experiments: ["priority_sessions"] });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOON, features: { priorities: true } });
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
    const n = await conv("jx7oth1");
    return { ada, bea, acme, p1, s, w, n };
  });
  let inputs = 100;
  /** A turn of `usd` on `conv` at `at`, stored as `rows` rows the way one API turn is. */
  const turn = (conv: Id<"conversations">, usd: number, at: number, rows = 1) => t.run(async (ctx: any) => {
    const usage = { input_tokens: inputs++, output_tokens: out(usd) };
    for (let i = 0; i < rows; i++) await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: `part ${i}`, model: MODEL, usage, timestamp: at + i });
  });
  await turn(ids.s, 10, NOON - HOUR, 2);
  await turn(ids.w, 6, NOON - 2 * HOUR);
  await turn(ids.s, 30, DAY_START - HOUR);
  /** A send into `conv` as `fields` says, through the one chokepoint every producer uses. */
  const send = (conv: Id<"conversations">, fields: Record<string, unknown> = {}): Promise<any> => t.run(async (ctx: any) => {
    const id = await enqueuePendingMessage(ctx, await ctx.db.get(conv), ids.ada, { content: "a wake", ...fields });
    return ctx.db.get(id);
  });
  const releases = (): Promise<any[]> => t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes("releaseCapHeld") && j.state.kind === "pending"));
  return { t, ...ids, turn, send, releases };
}

describe("the priority-session spend cap", () => {
  test("under the cap, a machine wake into a priority session is delivered now; a day is the person's own, not UTC's", async () => {
    const w = await world();
    // $16 today in Los Angeles; counted in UTC the $30 turn the night before would put it over.
    expect((await w.send(w.s, { origin: "scheduler" })).status).toBe("pending");
    expect((await w.send(w.s, { from_conversation_id: w.w })).status).toBe("pending");
    expect(await w.releases()).toHaveLength(0);
  });

  test("over the cap, a machine wake is held and delivered once the person's day rolls over", async () => {
    const w = await world();
    await w.turn(w.w, 5, NOON - HOUR / 2); // a worker's turn takes the day to $21
    const held = await w.send(w.s, { from_conversation_id: w.w });
    expect(held.status).toBe("held");
    const [job] = await w.releases();
    expect(job.scheduledTime).toBe(DAY_END);
    expect(job.args[0]).toEqual({ conversation_id: w.s, message_ids: [held._id] });
    // Still today (a clock that ran early): it waits on.
    await w.t.mutation((internal as any).pendingMessages.releaseCapHeld, job.args[0]);
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("held");
    // Ada's next day: delivered, and the session is woken for it.
    setSystemTime(new Date(DAY_END + 60_000));
    expect(await w.t.mutation((internal as any).pendingMessages.releaseCapHeld, job.args[0])).toEqual({ released: 1 });
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("pending");
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(w.s))).has_pending_messages).toBe(true);
    // Run again, it changes nothing.
    expect(await w.t.mutation((internal as any).pendingMessages.releaseCapHeld, job.args[0])).toEqual({ released: 0 });
  });

  test("over the cap, the person's own message goes straight in, carrying what waited", async () => {
    const w = await world();
    await w.turn(w.s, 5, NOON - HOUR / 2);
    const held = await w.send(w.s, { origin: "scheduler" });
    expect(held.status).toBe("held");
    expect((await w.send(w.s, { content: "keep going", human: true })).status).toBe("pending");
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("pending");
  });

  test("other sessions are never held, the person's workers included", async () => {
    const w = await world();
    await w.turn(w.s, 5, NOON - HOUR / 2);
    expect((await w.send(w.s, { origin: "scheduler" })).status).toBe("held");
    expect((await w.send(w.n, { origin: "scheduler" })).status).toBe("pending");
    expect((await w.send(w.w, { from_conversation_id: w.s })).status).toBe("pending");
    // A session filed under pri-1 that is not its own session is not held either.
    await w.t.run((ctx: any) => ctx.db.patch(w.n, { priority_id: w.p1 }));
    expect((await w.send(w.n, { content: "another wake", origin: "scheduler" })).status).toBe("pending");
  });
});

describe("show's spend line", () => {
  test("its owner reads its session's spend today and in all, and their priority sessions today against the cap", async () => {
    const w = await world();
    const got = await w.t.query((api as any).priorities.cliShow, { api_token: ADA, short_id: "pri-1" });
    const spend = got.spend;
    // Today: S $10 (one turn in two rows) + W $6; the $30 the night before is yesterday. In all: S $60 + W $10.
    expect(spend.session_today_usd).toBeCloseTo(16, 2);
    expect(spend.session_total_usd).toBeCloseTo(70, 2);
    expect(spend.today_usd).toBeCloseTo(16, 2);
    expect(spend.cap_usd).toBe(PRIORITY_SESSION_DAILY_CAP_USD);
    expect(PRIORITY_SESSION_DAILY_CAP_USD).toBe(20);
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
