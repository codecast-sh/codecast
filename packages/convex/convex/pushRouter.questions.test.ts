// The newest three unique questions go out on their own, oldest first, so a
// burst still names what several agents are waiting on without buzzing once
// per question. Older questions and everything else fold into one push.
import { afterEach, beforeEach, describe, expect, jest, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { enqueuePush, performPushFlush, planPushBatches } from "./pushRouter";

setDefaultTimeout(60_000);

// enqueuePush schedules a flush 20s out (AWAY_DEBOUNCE_MS); these tests flush
// by hand. Under real timers the scheduled flushes outlive the test and fire
// inside whatever file runs next, calling its fetch mock. Fake timers keep them here.
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

type Row = { type?: string; created_at?: number; data?: any; body?: string };

describe("planPushBatches", () => {
  test("each question is its own batch and the rest fold into one", () => {
    const rows: Row[] = [
      { type: "session_error", created_at: 1, body: "signed out" },
      { type: "decision_waiting", created_at: 2, data: { conversationId: "c1", entity_id: "c1" }, body: "Ship it?" },
      { type: "permission_request", created_at: 3, data: { conversationId: "c2" }, body: "Run rm?" },
      { type: "decision_passed", created_at: 4, data: { entity_id: "d9" }, body: "Passed to you" },
      { type: "doc_commented", created_at: 5, body: "comment" },
    ];
    expect(planPushBatches(rows).map((b) => b.rows.map((r) => r.body))).toEqual([
      ["Ship it?"],
      ["Run rm?"],
      ["Passed to you"],
      ["signed out", "comment"],
    ]);
  });

  test("news about a decision still folds: only the ones that ask something go alone", () => {
    const rows: Row[] = [
      { type: "decision_comment", created_at: 1, data: { entity_id: "d1" } },
      { type: "decision_answered_for_you", created_at: 2, data: { entity_id: "d2" } },
    ];
    expect(planPushBatches(rows)).toHaveLength(1);
  });

  test("the same question twice inside one flush is one push, the newer", () => {
    const rows: Row[] = [
      { type: "permission_request", created_at: 1, data: { conversationId: "c1" }, body: "first" },
      { type: "permission_request", created_at: 2, data: { conversationId: "c1" }, body: "second" },
      { type: "permission_request", created_at: 3, data: { conversationId: "c2" }, body: "other session" },
    ];
    expect(planPushBatches(rows).map((b) => b.rows[0].body)).toEqual(["second", "other session"]);
  });

  test("decision notices key on the card, not its session", () => {
    for (const type of ["decision_passed", "decision_escalated", "decision_assigned"]) {
      const rows: Row[] = [
        { type, created_at: 1, data: { conversationId: "c1", entity_id: "c1", decision_id: "d1" }, body: "first, stale" },
        { type, created_at: 2, data: { conversationId: "c1", entity_id: "c1", decision_id: "d2" }, body: "second" },
        { type, created_at: 3, data: { conversationId: "c1", entity_id: "c1", decision_id: "d1" }, body: "first, updated" },
      ];
      expect(planPushBatches(rows).map((b) => b.rows[0].body)).toEqual(["second", "first, updated"]);
    }
  });

  test("only the newest three unique questions go alone; older ones join ordinary news", () => {
    const rows: Row[] = [
      { type: "permission_request", created_at: 60, data: { conversationId: "c1" }, body: "first, updated" },
      { type: "session_error", created_at: 15, body: "signed out" },
      { type: "permission_request", created_at: 40, data: { conversationId: "c4" }, body: "fourth" },
      { type: "permission_request", created_at: 20, data: { conversationId: "c2" }, body: "second" },
      { type: "permission_request", created_at: 50, data: { conversationId: "c5" }, body: "fifth" },
      { type: "permission_request", created_at: 10, data: { conversationId: "c1" }, body: "first, stale" },
      { type: "permission_request", created_at: 30, data: { conversationId: "c3" }, body: "third" },
    ];
    expect(planPushBatches(rows).map((b) => b.rows.map((r) => r.body))).toEqual([
      ["fourth"],
      ["fifth"],
      ["first, updated"],
      ["second", "third", "signed out"],
    ]);
  });

  test("questions with nothing to key on are never merged", () => {
    const rows: Row[] = [
      { type: "permission_request", created_at: 1, body: "a" },
      { type: "permission_request", created_at: 2, body: "b" },
    ];
    expect(planPushBatches(rows)).toHaveLength(2);
  });
});

describe("a flush with several questions waiting", () => {
  test("rings once per question, each saying what it asks, beside one folded push for the rest", async () => {
    const t = convexTest(schema, allModules);
    const pushes = await t.run(async (ctx: any) => {
      const userId = await ctx.db.insert("users", {
        name: "Ada", push_token: "ExponentPushToken[x]", notifications_enabled: true, machine_wide_presence: false,
      } as any);
      const user = await ctx.db.get(userId);
      const queue = (type: string, body: string, data: Record<string, unknown> = {}) =>
        enqueuePush(ctx, { user, type, title: "Session", body, data: { type, ...data } });
      await queue("permission_request", "Allow git push?", { conversationId: "c1" });
      await queue("permission_request", "Allow rm -rf dist?", { conversationId: "c2" });
      await queue("session_error", "Signed out", { conversationId: "c3" });
      await queue("task_completed", "Task done");
      for (const row of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(row._id, { due_at: Date.now() - 1 });
      await performPushFlush(ctx, userId);
      expect(await ctx.db.query("push_outbox").collect()).toHaveLength(0);
      return (await ctx.db.query("push_ring").collect()).sort((a: any, b: any) => a.seq - b.seq);
    });
    expect(pushes.map((p: any) => [p.type, p.body])).toEqual([
      ["permission_request", "Allow git push?"],
      ["permission_request", "Allow rm -rf dist?"],
      ["aggregate", "1 session error · 1 task completed"],
    ]);
    expect(pushes[0].interruption_level).toBe("time-sensitive");
    expect(pushes[1].interruption_level).toBe("time-sensitive");
  });

  test("one question over the cap is still an aggregate, not a fourth individual push", async () => {
    const t = convexTest(schema, allModules);
    const pushes = await t.run(async (ctx: any) => {
      const userId = await ctx.db.insert("users", {
        name: "Ada", push_token: "ExponentPushToken[x]", notifications_enabled: true, machine_wide_presence: false,
      } as any);
      const user = await ctx.db.get(userId);
      for (const conversationId of ["c1", "c2", "c3", "c4"]) {
        await enqueuePush(ctx, {
          user,
          type: "permission_request",
          title: "Session",
          body: `Allow ${conversationId}?`,
          data: { type: "permission_request", conversationId },
        });
      }
      for (const row of await ctx.db.query("push_outbox").collect()) {
        await ctx.db.patch(row._id, {
          created_at: 9 + Number(row.data.conversationId.slice(1)),
          due_at: Date.now() - 1,
        });
      }
      await performPushFlush(ctx, userId);
      return (await ctx.db.query("push_ring").collect()).sort((a: any, b: any) => a.seq - b.seq);
    });
    expect(pushes.map((p: any) => [p.type, p.body])).toEqual([
      ["permission_request", "Allow c2?"],
      ["permission_request", "Allow c3?"],
      ["permission_request", "Allow c4?"],
      ["aggregate", "1 permission request"],
    ]);
    expect(pushes[3].data).toMatchObject({ type: "aggregate", count: 1 });
  });
});

describe("sendPushBatch urgency", () => {
  test.each([
    { name: "urgent-only", urgent: [true], expected: "time-sensitive" },
    { name: "plain-only", urgent: [false], expected: undefined },
    { name: "mixed urgent+plain aggregate", urgent: [true, false], expected: "time-sensitive" },
  ])("$name flush has the right interruption level", async ({ urgent, expected }) => {
    const t = convexTest(schema, allModules);
    const pushes = await t.run(async (ctx: any) => {
      const userId = await ctx.db.insert("users", {
        name: "Ada", push_token: "ExponentPushToken[x]", notifications_enabled: true, machine_wide_presence: false,
      } as any);
      const user = await ctx.db.get(userId);
      for (const [i, timeSensitive] of urgent.entries()) {
        await enqueuePush(ctx, {
          user,
          type: "agent_notice",
          title: "Session",
          body: `Alert ${i}`,
          data: { type: "agent_notice", ...(timeSensitive ? { timeSensitive: true } : {}) },
        });
      }
      for (const row of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(row._id, { due_at: Date.now() - 1 });
      await performPushFlush(ctx, userId);
      return ctx.db.query("push_ring").collect();
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0].type).toBe(urgent.length > 1 ? "aggregate" : "agent_notice");
    expect(pushes[0].interruption_level).toBe(expected);
  });
});
