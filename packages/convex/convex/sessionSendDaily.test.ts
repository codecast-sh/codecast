// Per-session send counts (lib/sessionSendDaily): written beside each logged
// send, rebuilt from the log the same, and backfilled once (sessionSendBackfill).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { maybeRecordUserSend } from "./lib/userSend";
import { DAY_SENDS_READ, QUARTER_MS, rebuildSessionSendDay, sessionSendDayStart } from "./lib/sessionSendDaily";
import { run as backfill } from "./sessionSendBackfill";
import { purgeConversationRows } from "./sessionDelete";
import { formatDecisionAnswer } from "@codecast/shared/contracts/decisionAnswers";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);

const DAY = 86_400_000;
const today = sessionSendDayStart(Date.now());

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada" });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const conv = (short_id: string) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: short_id, short_id, title: short_id,
      started_at: today, updated_at: today, message_count: 0, is_private: false, status: "active",
    });
    return { ada, bea, c1: await conv("jx7one1"), c2: await conv("jx7two2") };
  });
  /** A message typed into a session, through the live path: logged and counted. */
  const type = (c: Id<"conversations">, at: number, content = "fix the build", from?: Id<"users">) => t.run(async (ctx: any) => {
    const conversation = await ctx.db.get(c);
    const _id = await ctx.db.insert("messages", { conversation_id: c, role: "user", content, timestamp: at, ...(from ? { from_user_id: from } : {}) });
    return maybeRecordUserSend(ctx, conversation, { _id, role: "user", content, ...(from ? { from_user_id: from } : {}) } as any, at);
  });
  const rows = () => t.run(async (ctx: any) => (await ctx.db.query("session_send_daily").collect())
    .map((r: any) => ({ user: String(r.user_id), conv: String(r.conversation_id), day: r.day_start, total: r.total, last_at: r.last_at, quarters: r.quarters }))
    .sort((a: any, b: any) => `${a.user}${a.conv}${a.day}`.localeCompare(`${b.user}${b.conv}${b.day}`)));
  return { t, ...ids, type, rows };
}

describe("per-session send counts", () => {
  test("a typed send counts into its person's session and day, in its quarter hour; an option pick and a repeat do not", async () => {
    const { t, ada, bea, c1, c2, type, rows } = await world();
    await type(c1, today + 7 * 60_000);
    await type(c1, today + 14 * 60_000);
    await type(c1, today + DAY - 1);
    await type(c2, today - DAY + 3 * QUARTER_MS);
    // Bea typing in Ada's session is Bea's.
    await type(c1, today + QUARTER_MS, "looks right", bea);
    // An answer that picked an option is logged but is not typing.
    const decision = await t.run((ctx: any) => ctx.db.insert("session_decisions", { conversation_id: c1, question: "Ship it?", status: "answered", created_at: today } as any));
    await type(c1, today + 2 * QUARTER_MS, formatDecisionAnswer({ id: String(decision), question: "Ship it?", answer: "Yes" }));
    // The insert path seeing one message twice logs and counts it once.
    await t.run(async (ctx: any) => {
      const m = (await ctx.db.query("messages").collect())[0];
      await maybeRecordUserSend(ctx, await ctx.db.get(c1), { _id: m._id, role: "user", content: m.content } as any, m.timestamp);
    });

    const got = await rows();
    const of = (user: Id<"users">, c: Id<"conversations">, day: number) => got.find((r: any) => r.user === String(user) && r.conv === String(c) && r.day === day);
    const adaToday = of(ada, c1, today)!;
    expect(adaToday.total).toBe(3);
    expect(adaToday.last_at).toBe(today + DAY - 1);
    expect(adaToday.quarters[0]).toBe(2);
    expect(adaToday.quarters[95]).toBe(1);
    expect(of(ada, c2, today - DAY)).toMatchObject({ total: 1 });
    expect(of(ada, c2, today - DAY)!.quarters[3]).toBe(1);
    expect(of(bea, c1, today)).toMatchObject({ total: 1 });
    expect(got).toHaveLength(3);
    // The log holds the pick; the count does not.
    expect(await t.run(async (ctx: any) => (await ctx.db.query("user_sends").collect()).length)).toBe(6);
  });

  test("a rebuild sets a day to what the log says, writes nothing on a dry run, and nothing more when run again", async () => {
    const { t, ada, c1, c2, type, rows } = await world();
    for (let i = 0; i < 5; i++) await type(i % 2 ? c1 : c2, today + i * 3 * QUARTER_MS);
    const live = await rows();
    // What the live path wrote is what a rebuild would write.
    expect(await t.run((ctx: any) => rebuildSessionSendDay(ctx, ada, today, true))).toEqual({ read: 5, changed: 0, skipped: false });

    // A row lost, one wrong, and one no send backs.
    await t.run(async (ctx: any) => {
      const [first, second] = await ctx.db.query("session_send_daily").collect();
      await ctx.db.delete(first._id);
      await ctx.db.patch(second._id, { total: 99 });
      await ctx.db.insert("session_send_daily", { user_id: ada, conversation_id: c1, day_start: today - DAY, quarters: new Array(96).fill(0), total: 1, last_at: today - DAY });
    });
    expect(await t.run((ctx: any) => rebuildSessionSendDay(ctx, ada, today, false))).toMatchObject({ changed: 2 });
    expect((await rows()).length).toBe(2);
    expect(await t.run((ctx: any) => rebuildSessionSendDay(ctx, ada, today, true))).toMatchObject({ changed: 2 });
    expect(await t.run((ctx: any) => rebuildSessionSendDay(ctx, ada, today - DAY, true))).toMatchObject({ changed: 1 });
    expect(await rows()).toEqual(live);
    expect(await t.run((ctx: any) => rebuildSessionSendDay(ctx, ada, today, true))).toMatchObject({ changed: 0 });
  });

  test("the backfill fills every person's last days from the log, dry run first, page by page, and a second run writes nothing", async () => {
    const { t, bea, c1, c2, type, rows } = await world();
    // Twelve days of typing, two people, a send per hour of each day's first three hours.
    for (let d = 0; d < 12; d++) for (let h = 0; h < 3; h++) {
      await type(d % 2 ? c1 : c2, today - d * DAY + h * 3_600_000);
      await type(c1, today - d * DAY + h * 3_600_000 + 60_000, "and the docs", bea);
    }
    const live = await rows();
    await t.run(async (ctx: any) => { for (const r of await ctx.db.query("session_send_daily").collect()) await ctx.db.delete(r._id); });

    const step = (args: Record<string, unknown>) => t.run((ctx: any) => (backfill as any)._handler(ctx, args));
    const dry = await step({ numItems: 10 });
    expect(dry).toMatchObject({ dryRun: true, people: 2, sends_read: 72, rows_changed: 24, done: true });
    expect(await rows()).toEqual([]);

    // One person a page: the run hands on between people and finishes the table.
    let args: Record<string, unknown> = { dryRun: false, numItems: 1 };
    for (let i = 0; i < 10; i++) {
      const out: any = await step(args);
      if (out.done) break;
      args = { dryRun: false, numItems: 1, cursor: out.cursor, resume: out.resume };
    }
    expect(await rows()).toEqual(live);
    expect(await step({ dryRun: false, numItems: 10 })).toMatchObject({ rows_changed: 0, done: true });
  });

  test("the backfill hands a day that does not fit what a run has left to the next run, and skips only a day no run can read", async () => {
    const { t, ada, bea, c1, rows } = await world();
    // Logged sends only (as before the counts existed): Ada 2,000 on each of two days, Bea one day past a whole run.
    await t.run(async (ctx: any) => {
      const m = await ctx.db.insert("messages", { conversation_id: c1, role: "user", content: "x", timestamp: today } as any);
      const log = (user: Id<"users">, ts: number) => ctx.db.insert("user_sends", { user_id: user, conversation_id: c1, message_id: m, timestamp: ts, words: 1, text: "x", clipped: false });
      for (let i = 0; i < 2_000; i++) { await log(ada, today + i); await log(ada, today - DAY + i); }
      for (let i = 0; i < DAY_SENDS_READ + 1; i++) await log(bea, today - 2 * DAY + i);
    });
    const step = (args: Record<string, unknown>) => t.run((ctx: any) => (backfill as any)._handler(ctx, args));
    const outs: any[] = [];
    let args: Record<string, unknown> = { dryRun: false, numItems: 10 };
    for (let i = 0; i < 10; i++) {
      const out: any = await step(args);
      outs.push(out);
      if (out.done && !out.resume) break;
      args = { dryRun: false, numItems: 10, cursor: out.cursor, resume: out.resume };
    }
    // Ada's first day fits and her second waits for the next run; there Bea's day does not fit what is left, so it
    // waits too, and a run with the whole budget reads it, skips it and hands on what remains.
    expect(outs.map((o) => [o.rows_changed, o.days_skipped, !!o.resume])).toEqual([[1, 0, true], [1, 0, true], [0, 1, true], [0, 0, false]]);
    expect((await rows()).map((r: any) => [r.user, r.day, r.total])).toEqual([[String(ada), today - DAY, 2_000], [String(ada), today, 2_000]]);
  });

  test("deleting a session deletes its counts", async () => {
    const { t, c1, c2, type, rows } = await world();
    await type(c1, today + 60_000);
    await type(c2, today + 60_000);
    await t.run((ctx: any) => (purgeConversationRows as any)._handler(ctx, { conversation_id: String(c1) }));
    expect((await rows()).map((r: any) => r.conv)).toEqual([String(c2)]);
  });
});
