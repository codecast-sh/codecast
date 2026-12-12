// A priority's sessions moved in bounded pages (priorityPassSessions.ts): no
// transaction reads every session of a priority, every page converges, and a
// session the person placed stays theirs on every page.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { H, pass, proposal, stubModel, world } from "./priorityPassRun.testkit";
import * as passRun from "./priorityPassRun";
import * as passSessions from "./priorityPassSessions";
import * as prioritiesModule from "./priorities";

setDefaultTimeout(60_000);

const model = stubModel();
const pri = (api as any).priorities;

type World = Awaited<ReturnType<typeof world>>;
const as = (w: World, user: Id<"users">) => w.t.withIdentity({ subject: `${user}|session` });
const run = async (w: World) => {
  const r = await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
  expect(r.status).toBe("ok");
  return r;
};
/** Lands after the last pass, just under its cursor: the overlap reads it (LATE_MARGIN_MS, OVERLAP_MS). */
const late = () => Date.now() - 7 * 60_000;
const byShort = async (w: World, short_id: string) => (await w.priorities()).find((p: any) => p.short_id === short_id)!;

/** Ana's first pass: pri-1, holding jx7team. */
async function seeded() {
  const w = await world();
  await w.send(w.ana, w.teamConv, w.now - 3 * H, "get grader faults under ten percent");
  model.reply = () => JSON.stringify({ priorities: [proposal()], unassigned: [] });
  await run(w);
  return w;
}

describe("past 1,500 sessions on one priority", () => {
  const MANY = 1500;
  /** Each watched transaction's session reads (the limit each asked for; Infinity for a read of all) and the sessions it wrote. */
  type Tx = { fn: string; limits: number[]; read: number; patched: number; wrote: number };
  const watched: Array<[any, string]> = [
    [passRun.applyPlan, "applyPlan"], [passSessions.moveMergedSessions, "moveMergedSessions"], [prioritiesModule.merge, "merge"],
  ];
  let txs: Tx[] = [];
  const originals = new Map<any, any>();
  const countedQuery = (q: any, tx: Tx): any => new Proxy(q, {
    get(target, prop) {
      if (prop === Symbol.asyncIterator) {
        tx.limits.push(Infinity);
        return () => {
          const it = target[Symbol.asyncIterator]();
          return { next: async () => { const r = await it.next(); if (!r.done) tx.read++; return r; } };
        };
      }
      const val = target[prop];
      if (typeof val !== "function") return val;
      return (...a: any[]) => {
        const out = val.apply(target, a);
        if (prop === "take") { tx.limits.push(a[0]); return out.then((rows: any[]) => { tx.read += rows.length; return rows; }); }
        if (prop === "collect" || prop === "paginate") { tx.limits.push(prop === "paginate" ? a[0].numItems : Infinity); return out.then((r: any) => { tx.read += (r.page ?? r).length; return r; }); }
        if (prop === "first" || prop === "unique") { tx.limits.push(1); return out.then((r: any) => { if (r) tx.read++; return r; }); }
        return countedQuery(out, tx);
      };
    },
  });
  const countingCtx = (ctx: any, tx: Tx) => {
    const db = new Proxy(ctx.db, {
      get(target, prop) {
        if (prop === "query") return (table: string) => (table === "conversations" ? countedQuery(target.query(table), tx) : target.query(table));
        if (prop === "patch") return (id: any, ...rest: any[]) => { tx.wrote++; if (target.normalizeId("conversations", id)) tx.patched++; return target.patch(id, ...rest); };
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    return new Proxy(ctx, { get: (target, prop) => (prop === "db" ? db : target[prop]) });
  };
  beforeAll(() => {
    for (const [fn, name] of watched) {
      const orig = fn._handler;
      originals.set(fn, orig);
      fn._handler = (ctx: any, args: any) => {
        const tx: Tx = { fn: name, limits: [], read: 0, patched: 0, wrote: 0 };
        txs.push(tx);
        return orig(countingCtx(ctx, tx), args);
      };
    }
  });
  afterAll(() => { for (const [fn] of watched) fn._handler = originals.get(fn); });

  /** Every scheduled run, until none is left. */
  const drain = async (w: World) => {
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 5));
      await w.t.finishInProgressScheduledFunctions();
      const pending = (await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j: any) => j.state.kind === "pending" || j.state.kind === "inProgress");
      if (!pending.length) return;
    }
    throw new Error("scheduled runs never settled");
  };
  /** `n` sessions on a priority; `step` leaves a milestone key from before milestones went on each. */
  const make = (w: World, priority: Id<"priorities">, n: number, step?: string, fields: Record<string, unknown> = {}) => w.t.run(async (ctx) => {
    for (let i = 0; i < n; i++) {
      await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: `jx7m${priority}${i}`, team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: 1, updated_at: 1, message_count: 1, status: "active", priority_id: priority, ...(step ? { priority_step_key: step } : {}), ...fields,
      } as any);
    }
  });
  const onRows = (w: World, priority: Id<"priorities">) => w.t.run(async (ctx) => ctx.db.query("conversations").withIndex("by_priority", (q) => q.eq("priority_id", priority)).collect());
  const on = async (w: World, priority: Id<"priorities">) => (await onRows(w, priority)).length;
  /** Sessions on it still holding a milestone key: every move clears one. */
  const keyed = async (w: World, priority: Id<"priorities">) => (await onRows(w, priority)).filter((c) => c.priority_step_key !== undefined).length;
  const priority = (w: World, short_id: string, fields: Record<string, unknown> = {}) => w.t.run((ctx) => ctx.db.insert("priorities", {
    user_id: w.ana, workspace: w.team, short_id, title: short_id, summary: "", status: "active", ai_rank: 5, refs: [], first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1, ...fields,
  } as any));
  const applyPlan = (w: World, plan: Record<string, unknown>) => w.t.mutation(pass.applyPlan, {
    user_id: w.ana, workspace: w.team, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
    plan: { creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [], ...plan },
  });
  /** No transaction read every session of a priority: each read asked for a page, at most the count's own cap; none wrote more than a page of sessions. */
  const bounded = () => {
    expect(txs.length).toBeGreaterThan(1);
    for (const tx of txs) {
      expect({ fn: tx.fn, over: tx.limits.filter((n) => n > passSessions.SESSION_COUNT_CAP + 1) }).toEqual({ fn: tx.fn, over: [] });
      expect(tx.patched).toBeLessThanOrEqual(passSessions.SESSION_PAGE);
    }
  };
  beforeEach(() => { txs = []; });

  test("the pass's merge moves a page now and the rest in scheduled runs", async () => {
    const w = await seeded();
    const p1 = await byShort(w, "pri-1");
    const p8 = await priority(w, "pri-8");
    await make(w, p8, MANY, "s1");
    const before = await on(w, p1._id);
    txs = [];
    await applyPlan(w, { merges: [{ short_id: "pri-8", merged_into: "pri-1", step_keys: {} }] });
    expect(await on(w, p8)).toBe(MANY - passSessions.SESSION_PAGE);
    await drain(w);
    expect([await on(w, p8), await on(w, p1._id), await keyed(w, p1._id)]).toEqual([0, before + MANY, 0]);
    const survivor = await byShort(w, "pri-1");
    expect([survivor.session_count, survivor.session_count_capped]).toEqual([MANY + (p1.session_count ?? 0), true]);
    bounded();
  }, 180_000);

  test("the person's merge moves a page now and the rest in scheduled runs", async () => {
    const w = await seeded();
    const p1 = await byShort(w, "pri-1");
    const p9 = await priority(w, "pri-9");
    await make(w, p9, MANY, "s1");
    const before = await on(w, p1._id);
    txs = [];
    await as(w, w.ana).mutation(pri.merge, { short_id: "pri-9", into: "pri-1" });
    expect(await on(w, p9)).toBe(MANY - passSessions.SESSION_PAGE);
    await drain(w);
    expect([await on(w, p9), await on(w, p1._id), await keyed(w, p1._id)]).toEqual([0, before + MANY, 0]);
    bounded();
  }, 180_000);

  /** One session the person placed, `older` sessions before it and 250 after: past the newest page a write reads. */
  const placedAmong = async (w: World, priority: Id<"priorities">, older: number) => {
    await make(w, priority, older);
    await make(w, priority, 1, undefined, { priority_set_by: "person", session_id: "jx7placed" });
    await make(w, priority, 250);
    return w.t.run(async (ctx) => (await ctx.db.query("conversations").withIndex("by_priority", (q) => q.eq("priority_id", priority)).collect()).find((c) => c.session_id === "jx7placed")!._id);
  };

  for (const [where, older] of [["the first page", 0], ["the first page, after older sessions", 50], ["a scheduled page", 210]] as const) {
    test(`a pass merge keeps an old placed session the person's, in ${where}`, async () => {
      const w = await seeded();
      const p8 = await priority(w, "pri-8");
      const placed = await placedAmong(w, p8, older);
      await applyPlan(w, { merges: [{ short_id: "pri-8", merged_into: "pri-1", step_keys: {} }] });
      await drain(w);
      const survivor = await byShort(w, "pri-1");
      expect(await w.conversation(placed)).toMatchObject({ priority_id: survivor._id, priority_set_by: "person" });
      expect(await on(w, p8)).toBe(0);
      bounded();
    }, 120_000);
  }

  test("a merge's later pages follow its survivor when the person merged that away meanwhile, and a page scheduled before milestones went still runs", async () => {
    const w = await seeded();
    const p1 = await byShort(w, "pri-1");
    const p8 = await priority(w, "pri-8", { status: "merged", merged_into: p1._id });
    const p2 = await priority(w, "pri-2");
    // The pass merged pri-8 into pri-1; its first page ran, these 250 wait for the next.
    await make(w, p8, 250, "s1");
    await as(w, w.ana).mutation(pri.merge, { short_id: "pri-1", into: "pri-2" });
    await drain(w);
    // A page scheduled before milestones went carries step_keys: it is ignored.
    await w.t.mutation((internal as any).priorityPassSessions.moveMergedSessions, { from: p8, into: p1._id, step_keys: { s1: "s1" }, after: 0 });
    await drain(w);
    expect([await on(w, p8), await on(w, p1._id), await on(w, p2) >= 250, await keyed(w, p2)]).toEqual([0, 0, true, 0]);
  }, 120_000);

  test("a session the person said is not part of the survivor lets go on a scheduled page", async () => {
    const w = await seeded();
    const p1 = await byShort(w, "pri-1");
    const p8 = await priority(w, "pri-8");
    await make(w, p8, 250);
    // The newest session, on the scheduled page (oldest first), says it is not part of pri-1.
    await make(w, p8, 1, undefined, { session_id: "jx7not", priority_not: [p1._id] });
    await applyPlan(w, { merges: [{ short_id: "pri-8", merged_into: "pri-1", step_keys: {} }] });
    await drain(w);
    const not = await w.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).find((c) => c.session_id === "jx7not")!);
    expect(not.priority_id).toBeUndefined();
    expect([await on(w, p8), await on(w, p1._id)]).toEqual([0, 250 + (p1.session_count ?? 0)]);
    bounded();
  }, 120_000);
});
