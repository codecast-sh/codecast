// Pointers that sit in arrays, in a polymorphic entity id or in a person's own words, and the cost of looking for them: a doc
// that lists the session, a subscription to it, a task or plan its owner named, the pages of the scan and the rows the check reads.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { linkConversationToObject } from "./dispatchHelpers";
import { makePermanent } from "./lib/accessKeys";
import { deleteTemporarySessionRows } from "./lib/temporarySessions";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { scrubDerived } from "./lib/temporaryScrub";
import { insertTaskComment } from "./tasks";
import { HOUR, convOf, due, live, phase, row, rowOf, setup, sweep, temporary, type World } from "./temporarySessions.testkit";
import type { Id } from "./_generated/dataModel";

const insert = (w: World, table: string, fields: Record<string, unknown>) => w.t.run((ctx: any) => row(ctx, table, fields));
const exists = (w: World, id: unknown) => w.t.run(async (ctx: any) => !!(await ctx.db.get(id)));
const mark = (w: World, conv: Id<"conversations">) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const unmarked = (w: World, extra: Record<string, unknown> = {}): Promise<Id<"conversations">> =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));

/** A db that counts the rows its reads return. */
function counting(ctx: any) {
  let reads = 0;
  const count = (rows: any) => { reads += Array.isArray(rows) ? rows.length : rows ? 1 : 0; return rows; };
  const wrap = (q: any): any => new Proxy(q, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      if (prop === "take" || prop === "first" || prop === "collect" || prop === "unique") return async (...a: any[]) => count(await value.apply(target, a));
      return (...a: any[]) => wrap(value.apply(target, a));
    },
  });
  const db = new Proxy(ctx.db, {
    get(target, prop) {
      if (prop === "query") return (table: string) => wrap(target.query(table));
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ctx: { db }, reads: () => reads };
}

describe("a doc that lists the session", () => {
  test("a doc the session did not start takes it into related_conversation_ids: permanent at once, and the delete keeps it", async () => {
    const w = await setup();
    const a = await unmarked(w);
    const doc = await insert(w, "docs", { user_id: w.me, team_id: w.team, conversation_id: a, related_conversation_ids: [a], first_linked_conversation: a });
    const s = await temporary(w, 3 * HOUR);
    await w.t.run((ctx: any) => linkConversationToObject(ctx, w.me, "doc", String(doc), s));
    expect(await rowOf(w.t, s)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
    expect((await w.t.run((ctx: any) => ctx.db.get(doc))).related_conversation_ids).toEqual([a, s]);
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, s)).not.toBeNull();
  });

  test("the link written before the mark refuses the mark, for the owner's doc and for a teammate's team doc", async () => {
    const w = await setup();
    const a = await unmarked(w);
    const b = await unmarked(w);
    const s1 = await unmarked(w);
    const s2 = await unmarked(w);
    await insert(w, "docs", { user_id: w.me, conversation_id: a, related_conversation_ids: [a, s1], first_linked_conversation: a });
    await insert(w, "docs", { user_id: w.mate, team_id: w.team, conversation_id: b, related_conversation_ids: [b, s2], first_linked_conversation: b, updated_at: Date.now() });
    await expect(mark(w, s1)).rejects.toThrow(/Something already points at this session \(doc\)/);
    await expect(mark(w, s2)).rejects.toThrow(/Something already points at this session \(doc\)/);
  });

  test("a link no write hook saw is found by the delete's last check, and nothing is deleted", async () => {
    const w = await setup();
    const a = await unmarked(w);
    const s = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const doc = await insert(w, "docs", { user_id: w.mate, team_id: w.team, conversation_id: a, related_conversation_ids: [a, s], first_linked_conversation: a, updated_at: Date.now() });
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, s)).not.toBeNull();
    expect(await exists(w, doc)).toBe(true);
    expect(await rowOf(w.t, s)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
  });
});

describe("subscriptions to the session", () => {
  const sub = (w: World, user: Id<"users">, conv: unknown) => insert(w, "entity_subscriptions", { user_id: user, entity_type: "conversation", entity_id: String(conv), reason: "watching", muted: false });

  test("the owner's own watch setting goes with the session, and another session's stays", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const other = await unmarked(w);
    const mine = await sub(w, w.me, conv);
    const kept = await sub(w, w.me, other);
    const bell = await insert(w, "notifications", { recipient_user_id: w.me, entity_type: "conversation", entity_id: String(conv), message: "idle" });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await exists(w, mine)).toBe(false);
    expect(await exists(w, bell)).toBe(false);
    expect(await exists(w, kept)).toBe(true);
    expect(await w.as(w.me).query(api.sessionWatch.listMine, {})).toEqual([]);
  });

  test("another person's subscription is a teammate trace: the sweep keeps the session, and marking is refused", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const theirs = await sub(w, w.mate, conv);
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "teammate" });
    expect(await exists(w, theirs)).toBe(true);
    const fresh = await unmarked(w);
    await sub(w, w.mate, fresh);
    await expect(mark(w, fresh)).rejects.toThrow(/shared or someone else can reach it/);
  });
});

describe("a task or plan the owner's own words named", () => {
  test("a personal private session names a teammate's team task before the mark: marking is refused", async () => {
    const w = await setup();
    const task = await insert(w, "tasks", { user_id: w.mate, team_id: w.team, short_id: "ct-abc12", workspace: `team:${w.team}` });
    const conv = await unmarked(w, { team_id: undefined });
    await w.as(w.me).mutation(api.messages.addMessage, { conversation_id: conv, role: "user", content: "see ct-abc12 for the details" } as any);
    expect((await w.t.run((ctx: any) => ctx.db.get(task))).conversation_ids).toEqual([conv]);
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(task\)/);
  });

  test("the same for a plan, and a word that names a task that does not list the session is no trace", async () => {
    const w = await setup();
    const conv = await unmarked(w, { team_id: undefined });
    const plan = await insert(w, "plans", { user_id: w.mate, team_id: w.team, short_id: "pl-abc12", workspace: `team:${w.team}`, session_ids: [conv] });
    await insert(w, "tasks", { user_id: w.mate, team_id: w.team, short_id: "ct-zzz99", workspace: `team:${w.team}`, conversation_ids: [] });
    await insert(w, "messages", { conversation_id: conv, role: "user", content: "about ct-zzz99, and also pl-abc12", timestamp: 5 });
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(plan\)/);
    await w.t.run((ctx: any) => ctx.db.patch(plan, { session_ids: [] }));
    expect(await mark(w, conv)).toMatchObject({ phase: "active" });
  });

  test("a mention the mark's own check did not reach is found by the delete's check", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { team_id: undefined });
    await sweep(w.t);
    await insert(w, "messages", { conversation_id: conv, role: "user", content: "see ct-late1", timestamp: 5 });
    const task = await insert(w, "tasks", { user_id: w.mate, team_id: w.team, short_id: "ct-late1", workspace: `team:${w.team}`, conversation_ids: [conv] });
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await exists(w, task)).toBe(true);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
  });
});

describe("what the scan reads", () => {
  test("a run of thousands of rows under one key is read once, each pass within its budget", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other" });
    const RUN = 3000;
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < RUN; i++) await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/one/path", user_id: w.me, conversation_ids: i % 7 === 0 ? [conv] : i % 11 === 0 ? [conv, other] : [other] });
    });
    const BUDGET = 400;
    let place: any;
    let total = 0;
    let passes = 0;
    for (;;) {
      const out = await w.t.run(async (ctx: any) => {
        const c = counting(ctx);
        const r = await scrubDerived(c.ctx, await ctx.db.get(conv), { left: BUDGET }, {}, place);
        return { r, reads: c.reads() };
      });
      total += out.reads;
      passes++;
      expect(out.reads).toBeLessThanOrEqual(BUDGET + 200);
      place = out.r.place;
      if (out.r.outcome === "done") break;
      if (passes > 200) throw new Error("the scrub never ended");
    }
    // Linear in the run: a page that re-read the run would have read tens of thousands of rows.
    expect(total).toBeLessThan(RUN * 2);
    const rows = await w.t.run((ctx: any) => ctx.db.query("project_memory").collect());
    expect(rows.filter((r: any) => r.conversation_ids.some((c: unknown) => String(c) === String(conv)))).toEqual([]);
    expect(rows).toHaveLength(RUN - Math.ceil(RUN / 7));
    expect(rows.every((r: any) => r.conversation_ids.length > 0)).toBe(true);
  });

  test("the last check reads a table whose pointer is written at creation only up to the mark", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const markedAt = (await rowOf(w.t, conv)).created_at;
    // Rows other people wrote after the mark: their writers call makePermanent, so the check does not read them.
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 300; i++) {
        await row(ctx, "decisions", { user_id: w.mate });
        await row(ctx, "task_comments", { author: "x" });
        await row(ctx, "chat_messages", { team_id: w.team, user_id: w.mate, created_at: Date.now() + i });
      }
    });
    const read = (until: number | undefined) => w.t.run(async (ctx: any) => {
      const c = counting(ctx);
      const check = await fullTraceCheck(c.ctx, await ctx.db.get(conv), [], { left: 100_000 }, undefined, until);
      return { check, reads: c.reads() };
    });
    const bounded = await read(markedAt);
    const unbounded = await read(undefined);
    expect(bounded.check.trace).toBeNull();
    expect(unbounded.reads - bounded.reads).toBeGreaterThanOrEqual(900);
    expect(bounded.reads).toBeLessThan(200);
  });
});

describe("a task comment delivered to the session", () => {
  test("the session that takes a teammate's comment is permanent at once", async () => {
    const w = await setup();
    const task = await insert(w, "tasks", { user_id: w.me, team_id: w.team, short_id: "ct-dlv01" });
    const conv = await temporary(w, 60_000, { active_task_id: task });
    await live(w, conv, "working");
    expect(await phase(w.t, conv)).toBe("active");
    await w.t.run((ctx: any) => insertTaskComment(ctx, task, { author: "me", text: "please also check the logs", comment_type: "note" } as any, w.me));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
  });
});

describe("a trace written while the delete runs", () => {
  test("the next pass stops before the conversation goes, and the session is permanent again", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 600; i++) await row(ctx, "patterns", { user_id: w.me, source_conversation_id: conv }); });
    await due(w.t);
    const pass = (budget: number) => w.t.run(async (ctx: any) => deleteTemporarySessionRows(ctx, await ctx.db.query("temporary_sessions").first(), { left: budget }));
    expect(await pass(150)).toBe("more");
    expect(await phase(w.t, conv)).toBe("deleting");
    // A push webhook links a commit to the session mid-purge.
    expect(await w.t.run((ctx: any) => makePermanent(ctx, conv, "commit"))).toBe(false);
    expect(await phase(w.t, conv)).toBe("deleting");
    expect((await rowOf(w.t, conv)).rescue_reason).toBe("commit");
    expect(await pass(150)).toBe("permanent");
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "commit" });
    expect((await rowOf(w.t, conv)).rescue_reason).toBeUndefined();
    const kept = await convOf(w.t, conv);
    expect(kept).not.toBeNull();
    expect(kept.temporary_expired_at).toBeUndefined();
    expect(await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect())).toEqual([]);
  });

  test("a Keep is still refused while the delete runs, and records nothing", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 300; i++) await row(ctx, "patterns", { user_id: w.me, source_conversation_id: conv }); });
    await due(w.t);
    await w.t.run(async (ctx: any) => deleteTemporarySessionRows(ctx, await ctx.db.query("temporary_sessions").first(), { left: 120 }));
    expect(await phase(w.t, conv)).toBe("deleting");
    await expect(w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv })).rejects.toThrow(/already being deleted/);
    expect((await rowOf(w.t, conv)).rescue_reason).toBeUndefined();
  });
});

describe("a legacy session with a team and no privacy flag", () => {
  test("it is not private: marking is refused, as the comment in markTemporary says", async () => {
    const w = await setup();
    const conv = await unmarked(w, { is_private: undefined, team_visibility: undefined });
    await expect(mark(w, conv)).rejects.toThrow(/shared or someone else can reach it/);
    const personal = await unmarked(w, { is_private: undefined, team_visibility: undefined, team_id: undefined });
    expect(await mark(w, personal)).toMatchObject({ phase: "active" });
  });
});
