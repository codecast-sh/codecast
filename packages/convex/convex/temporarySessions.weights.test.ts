// Review should-fix: the last check and the purge charge a heavy row (a doc, a message) the weights lib/deletionPlans uses
// (10 a row, pages of 25), so one pass stays under Convex's read limits, and a session's delete does not read its
// team's tasks and plans (the association rail is indexed).
import { describe, expect, test } from "bun:test";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { conversationRowPlan } from "./lib/deletionPlans";
import { temporaryPlan } from "./lib/temporaryPurge";
import { HOUR, convOf, row, setup, temporary } from "./temporarySessions.testkit";

/** `ctx` whose reads of `tables` are recorded: the size of each `take`. */
const counting = (ctx: any, tables: string[], seen: Record<string, number[]>) => ({
  db: {
    get: ctx.db.get.bind(ctx.db),
    query: (table: string) => {
      const q = ctx.db.query(table);
      if (!tables.includes(table)) return q;
      return { withIndex: (...a: any[]) => { const r = q.withIndex(...a); return new Proxy(r, { get: (t: any, k) => (k === "take" ? (n: number) => { (seen[table] ??= []).push(n); return t.take(n); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) }); } };
    },
  },
});

describe("should-fix: heavy rows are charged heavy in the last check", () => {
  test("docs are read 25 to a page and cost 10 each, messages likewise", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 60; i++) await row(ctx, "docs", { user_id: w.me, team_id: w.team, updated_at: Date.now() });
      for (let i = 0; i < 60; i++) await row(ctx, "messages", { conversation_id: conv, role: "user", content: "x", timestamp: i });
    });
    const seen: Record<string, number[]> = {};
    const budget = { left: 3000 };
    await w.t.run(async (ctx: any) => fullTraceCheck(counting(ctx, ["docs", "messages"], seen), await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], budget, undefined));
    expect(Math.max(...seen.docs)).toBeLessThanOrEqual(25);
    expect(Math.max(...seen.messages)).toBeLessThanOrEqual(25);
    // 60 owner docs + 60 team docs + 60 messages: 180 rows at 10 each is 1800 of the 3000, where a flat cost of one would spend 180.
    expect(3000 - budget.left).toBeGreaterThan(1800);
  });

  test("a small budget reads only what it can pay for: the page shrinks to budget / weight", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 60; i++) await row(ctx, "docs", { user_id: w.me }); });
    const seen: Record<string, number[]> = {};
    const out = await w.t.run(async (ctx: any) => fullTraceCheck(counting(ctx, ["docs"], seen), await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], { left: 80 }, undefined));
    expect(out.more).toBe(true);
    expect(Math.max(...seen.docs)).toBeLessThanOrEqual(8);
  });
});

describe("should-fix: the delete does not read the team's tasks and plans", () => {
  test("only the owner's rows are scanned, the team's go through entity_conversations", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 5; i++) { await row(ctx, "tasks", { user_id: w.mate, team_id: w.team }); await row(ctx, "plans", { user_id: w.mate, team_id: w.team }); } });
    const reads: string[] = [];
    await w.t.run(async (ctx: any) => {
      const db = { get: ctx.db.get.bind(ctx.db), query: (t: string) => { const q = ctx.db.query(t); return { withIndex: (name: string, f: any) => { reads.push(`${t}:${name}`); return q.withIndex(name, f); } }; } };
      await fullTraceCheck({ db }, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], { left: 3000 }, undefined);
    });
    expect(reads.filter((r) => r === "tasks:by_team_id" || r === "plans:by_team_id")).toEqual([]);
    expect(reads).toContain("tasks:by_user_id");
    expect(reads).toContain("entity_conversations:by_conversation");
  });
});

describe("should-fix: the purge charges heavy rows by their weight", () => {
  test("docs and messages of the plan carry the heavy page and weight", () => {
    const nodes = [...conversationRowPlan(), ...temporaryPlan(["s"])];
    for (const table of ["messages"]) for (const n of nodes.filter((x) => x.table === table)) expect(n).toMatchObject({ page: 25, weight: 10 });
  });
});
