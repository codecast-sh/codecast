// The priority-session spend cap (ct-110187, ct-110188, design doc pl-1202
// Cost and limits): a person's priority sessions and every session nested
// under them spend at most PRIORITY_SESSION_DAILY_CAP_USD a day in their
// timezone, counted as usage folds into their day rows (priority_spend_hours);
// past it a machine wake into a priority session waits for their next day,
// while their own words (typed, in chat, a goal they set) go straight in and
// other sessions are never held. `show` gives the owner the spend line.
// Synthetic data only.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { enqueuePendingMessage } from "./pendingMessages";
import { performGoalControl, performSetGoal } from "./sessionGoals";
import { PRIORITY_SESSION_DAILY_CAP_USD } from "./lib/prioritySpend";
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
  /** Every row sent into `conv`, oldest first. */
  const rowsInto = (conv: Id<"conversations">): Promise<any[]> => t.run((ctx: any) =>
    ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv)).collect());
  return { t, ...ids, turn, send, releases, rowsInto };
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
    await w.turn(w.ww, 5, NOON - HOUR / 2); // a worker's worker's turn takes the day to $21
    const held = await w.send(w.s, { from_conversation_id: w.w });
    expect(held.status).toBe("held");
    const [job] = await w.releases();
    expect(job.scheduledTime).toBe(DAY_END);
    expect(job.args[0]).toEqual({ conversation_id: w.s, message_ids: [held._id] });
    // Still today (a clock that ran early): it waits on.
    await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, job.args[0]);
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("held");
    // Ada's next day: delivered, and the session is woken for it.
    setSystemTime(new Date(DAY_END + 60_000));
    expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, job.args[0])).toEqual({ released: 1 });
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("pending");
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(w.s))).has_pending_messages).toBe(true);
    // Run again, it changes nothing.
    expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, job.args[0])).toEqual({ released: 0 });
  });

  test("over the cap, the model/effort picker's raw slash command, sent from no session, is the person's act and goes straight in", async () => {
    const w = await world();
    await w.turn(w.ww, 5, NOON - HOUR / 2);
    const res = await w.t.mutation((api as any).pendingMessages.sendSessionMessage, { api_token: ADA, to: "jx7pri1", body: "/model sonnet", raw: true });
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(res.message_id))).status).toBe("pending");
    expect(await w.releases()).toHaveLength(0);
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

describe("what the cap counts", () => {
  test("a session that replaced its priority's session does not take the old one's spend back", async () => {
    const w = await world();
    // pri-1's session is replaced by S2; S's spend today stays counted, so S2's $5 still reaches the cap.
    const s2 = await w.t.run(async (ctx: any) => {
      const s2 = await ctx.db.insert("conversations", { user_id: w.ada, team_id: w.acme, agent_type: "claude_code", session_id: "uuid-s2", short_id: "jx7pri2", title: "s2", model: MODEL, started_at: NOON, updated_at: NOON, message_count: 1, is_private: true, status: "active", priority_id: w.p1 });
      await ctx.db.patch(w.p1, { session_id: s2 });
      return s2;
    });
    expect((await w.send(s2, { origin: "scheduler" })).status).toBe("pending");
    await w.turn(s2, 5, NOON - HOUR / 2);
    expect((await w.send(s2, { content: "another wake", origin: "scheduler" })).status).toBe("held");
  });
});

describe("a person's own acts are never held", () => {
  /** Ada over the cap. */
  async function over() {
    const w = await world();
    await w.turn(w.s, 5, NOON - HOUR / 2);
    expect((await w.send(w.s, { origin: "scheduler" })).status).toBe("held");
    return w;
  }
  const as = (w: Awaited<ReturnType<typeof world>>) => w.t.withIdentity({ subject: w.ada });

  test("her @mention of the session in chat goes straight in; another session's mention of it waits", async () => {
    const w = await over();
    await as(w).mutation(api.chat.sendMessage, { channel_id: w.channel, content: "@jx7pri1 what is left on the beta?" });
    const mine = (await w.rowsInto(w.s)).find((r) => r.content.includes("what is left on the beta"));
    expect(mine?.status).toBe("pending");
    await as(w).mutation(api.chat.sendMessage, { channel_id: w.channel, content: "@jx7pri1 the deploy is green", origin: "agent", origin_session_id: String(w.n) });
    const agents = (await w.rowsInto(w.s)).find((r) => r.content.includes("the deploy is green"));
    expect(agents?.status).toBe("held");
  });

  test("her reply in a thread the session started goes straight in", async () => {
    const w = await over();
    const root = await as(w).mutation(api.chat.sendMessage, { channel_id: w.channel, content: "Split the beta in two?", origin: "agent", origin_session_id: String(w.s) });
    await as(w).mutation(api.chat.sendMessage, { channel_id: w.channel, thread_root_id: root.message_id, content: "yes, split it" });
    const reply = (await w.rowsInto(w.s)).find((r) => r.content.includes("yes, split it"));
    expect(reply?.status).toBe("pending");
  });

  test("setting the session's goal goes straight in", async () => {
    const w = await over();
    await w.t.run((ctx: any) => performSetGoal(ctx, w.ada, w.s, "Ship the beta to ten teams", true, "ck-goal"));
    const start = (await w.rowsInto(w.s)).find((r) => r.content.includes("Ship the beta to ten teams"));
    expect(start?.status).toBe("pending");
  });

  test("her Resume of the session's goal goes straight in", async () => {
    const w = await over();
    await w.t.run((ctx: any) => performSetGoal(ctx, w.ada, w.s, "Ship the beta to ten teams", true, "ck-goal"));
    await w.t.run((ctx: any) => performGoalControl(ctx, w.ada, w.s, "pause", true));
    await w.t.run((ctx: any) => performGoalControl(ctx, w.ada, w.s, "resume", true));
    const resume = (await w.rowsInto(w.s)).find((r) => r.client_id?.includes("resume:"));
    expect(resume?.status).toBe("pending");
  });

  test("another session setting or resuming the goal through the CLI is no act of hers, and waits", async () => {
    const w = await over();
    await w.t.mutation((api as any).sessionGoals.cliSet, { api_token: ADA, session: "jx7pri1", objective: "Ship the beta to ten teams", from_session: "jx7oth1" });
    const start = (await w.rowsInto(w.s)).find((r) => r.content.includes("Ship the beta to ten teams"));
    expect(start?.status).toBe("held");
    await w.t.mutation((api as any).sessionGoals.cliControl, { api_token: ADA, session: "jx7pri1", op: "pause" });
    await w.t.mutation((api as any).sessionGoals.cliControl, { api_token: ADA, session: "jx7pri1", op: "resume", from_session: "jx7oth1" });
    const resume = (await w.rowsInto(w.s)).find((r) => r.client_id?.includes("resume:"));
    expect(resume?.status).toBe("held");
  });

  test("a bot's mention of the session, or its reply in the session's thread, is no person's act, and waits", async () => {
    const w = await over();
    const bot = await w.t.run(async (ctx: any) => {
      // The bot can name S only when the team can see it.
      await ctx.db.patch(w.s, { is_private: false, team_visibility: "full" });
      const bot = await ctx.db.insert("users", { name: "Deploy bot", is_bot: true });
      await ctx.db.insert("team_memberships", { user_id: bot, team_id: w.acme, role: "member", joined_at: 1 });
      return bot;
    });
    const asBot = w.t.withIdentity({ subject: bot });
    await asBot.mutation(api.chat.sendMessage, { channel_id: w.channel, content: "@jx7pri1 build 412 passed" });
    const root = await w.t.withIdentity({ subject: w.ada }).mutation(api.chat.sendMessage, { channel_id: w.channel, content: "Is the build green?", origin: "agent", origin_session_id: String(w.s) });
    await asBot.mutation(api.chat.sendMessage, { channel_id: w.channel, thread_root_id: root.message_id, content: "build 413 passed" });
    const rows = await w.rowsInto(w.s);
    for (const text of ["build 412 passed", "build 413 passed"]) expect(rows.find((r) => r.content.includes(text))?.status).toBe("held");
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

describe("held wakes on a session that ended", () => {
  test("are dropped at release, not held for ever", async () => {
    const w = await world();
    await w.turn(w.s, 5, NOON - HOUR / 2);
    const held = await w.send(w.s, { origin: "scheduler" });
    expect(held.status).toBe("held");
    const [job] = await w.releases();
    await w.t.run((ctx: any) => ctx.db.patch(w.s, { ended_at: NOON + HOUR }));
    setSystemTime(new Date(DAY_END + 60_000));
    expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, job.args[0])).toEqual({ released: 0, dropped: 1 });
    expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("cancelled");
    // Nothing is scheduled again: only the first release job is there.
    expect(await w.releases()).toHaveLength(1);
  });

  test("are dropped on a session that was killed or replaced, so the old session never wakes beside the new one", async () => {
    for (const gone of [{ inbox_killed_at: NOON + HOUR }, "replaced"] as const) {
      const w = await world();
      await w.turn(w.s, 5, NOON - HOUR / 2);
      const held = await w.send(w.s, { origin: "scheduler" });
      expect(held.status).toBe("held");
      const [job] = await w.releases();
      await w.t.run((ctx: any) => (gone === "replaced" ? ctx.db.patch(w.p1, { session_id: w.n }) : ctx.db.patch(w.s, gone)));
      setSystemTime(new Date(DAY_END + 60_000));
      expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, job.args[0])).toEqual({ released: 0, dropped: 1 });
      expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("cancelled");
    }
  });

  test("are dropped when the priority was set aside or snoozed while they waited", async () => {
    for (const asleep of [{ status: "set_aside" }, { snoozed_until: DAY_END + 7 * (DAY_END - DAY_START) }]) {
      const w = await world();
      await w.turn(w.s, 5, NOON - HOUR / 2);
      const held = await w.send(w.s, { origin: "scheduler" });
      expect(held.status).toBe("held");
      const [job] = await w.releases();
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, asleep));
      setSystemTime(new Date(DAY_END + 60_000));
      expect(await w.t.mutation((internal as any).prioritySpendHold.releaseCapHeld, job.args[0])).toEqual({ released: 0, dropped: 1 });
      expect((await w.t.run((ctx: any): Promise<any> => ctx.db.get(held._id))).status).toBe("cancelled");
    }
  });
});

describe("show's spend line", () => {
  test("its owner reads its session's spend today and in all, and their priority sessions today against the cap", async () => {
    const w = await world();
    const got = await w.t.query((api as any).priorities.cliShow, { api_token: ADA, short_id: "pri-1" });
    const spend = got.spend;
    // Today: S $10 + W $6; the $30 the night before is yesterday, and N's $50 no priority session's. In all: S $60 + W $10.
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
