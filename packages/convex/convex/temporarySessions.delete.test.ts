// The delete's passes: the last check reads every owner's tasks, plans and chat, a pass that ends the check looks at
// the indexed pointers again, a scrub that deletes rows in the run it pages misses none, a message that had not synced
// before the expiry is kept with the session, and the rows that are no trace go with it.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { deleteTemporarySessionRows } from "./lib/temporarySessions";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { HOUR, convOf, live, phase, row, rowOf, setup, sweep, temporary, type World, due, deleteNow } from "./temporarySessions.testkit";
import type { Id } from "./_generated/dataModel";

const insert = (w: World, table: string, fields: Record<string, unknown>) => w.t.run((ctx: any) => row(ctx, table, fields));
const pass = (w: World, budget: number) => w.t.run(async (ctx: any) => { const t = await ctx.db.query("temporary_sessions").first(); return deleteTemporarySessionRows(ctx, t, { left: budget }); });

describe("a teammate's row that names the session, written while it was visible", () => {
  const mine = (w: World) => ({ team_id: w.team, user_id: w.mate });
  const theirs: Record<string, [string, (w: World, c: Id<"conversations">, sid: string) => Promise<unknown>]> = {
    // A teammate's task or plan that names the session is found through the association rail (entity_conversations, indexed
    // by conversation) that every writer of such a list also writes, not by reading the team's rows.
    "a task that lists it": ["task", async (w, c) => { const t = await insert(w, "tasks", { ...mine(w), conversation_ids: [c] }); await insert(w, "entity_conversations", { conversation_id: c, entity_type: "task", entity_id: String(t), user_id: w.mate }); return t; }],
    "a task whose review it wrote": ["task", async (w, c) => { const t = await insert(w, "tasks", { ...mine(w), review_verdict: { by_conversation_id: c } }); await insert(w, "entity_conversations", { conversation_id: c, entity_type: "task", entity_id: String(t), user_id: w.mate }); return t; }],
    "a plan that lists it": ["plan", async (w, c) => { const p = await insert(w, "plans", { ...mine(w), session_ids: [c] }); await insert(w, "entity_conversations", { conversation_id: c, entity_type: "plan", entity_id: String(p), user_id: w.mate }); return p; }],
    "a plan it currently works": ["plan", async (w, c) => { const p = await insert(w, "plans", { ...mine(w), current_session_id: c }); await insert(w, "entity_conversations", { conversation_id: c, entity_type: "plan", entity_id: String(p), user_id: w.mate }); return p; }],
    "a chat line that mentions it": ["chat", (w, c) => insert(w, "chat_messages", { ...mine(w), created_at: Date.now() + 1000, mentions: [{ kind: "session", conversation_id: c }] })],
    "a chat line that forks it": ["chat", (w, c) => insert(w, "chat_messages", { ...mine(w), created_at: Date.now() + 1000, fork_conversation_id: c })],
    "a chat thread handed to it": ["chat", (w, _c, sid) => insert(w, "chat_messages", { ...mine(w), created_at: Date.now() + 1000, bound_session_id: sid })],
  };
  for (const [what, [reason, make]] of Object.entries(theirs)) {
    test(`${what}: marking is refused`, async () => {
      const w = await setup();
      const conv: Id<"conversations"> = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true }));
      await make(w, conv, (await convOf(w.t, conv)).session_id);
      await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv })).rejects.toThrow(new RegExp(`Something already points at this session \\(${reason}\\)`));
    });

    test(`${what}: the delete's check finds it and keeps the session`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await sweep(w.t);
      const pointer = await make(w, conv, (await convOf(w.t, conv)).session_id);
      await due(w.t);
      await sweep(w.t);
      expect(await convOf(w.t, conv)).not.toBeNull();
      expect(await w.t.run((ctx: any) => ctx.db.get(pointer))).not.toBeNull();
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });
    });
  }
});

describe("the check's reads are counted", () => {
  test("every message a share names is charged to the budget, and a page of shares is capped", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other" });
    const ids: unknown[] = [];
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 25; i++) ids.push(await row(ctx, "messages", { conversation_id: other, role: "user", content: "x" }));
      for (let i = 0; i < 30; i++) await row(ctx, "message_shares", { message_id: ids[0], message_ids: ids.slice(1), user_id: w.me });
    });
    // A message is a heavy row: each costs 10 of the budget, as in lib/deletionPlans.
    const budget = { left: 10_000 };
    const check = await w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [], budget, { step: "message_shares", after: null }));
    expect(check.more).toBe(false);
    expect(budget.left).toBeLessThan(10_000 - 30 * 25 * 10 + 1);
    // A tight budget stops inside the table instead of reading the whole of it.
    const tight = { left: 100 };
    const stopped = await w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [], tight, { step: "message_shares", after: null }));
    expect(stopped.more).toBe(true);
  });
});

describe("a pass that ends the check looks at the indexed pointers again", () => {
  const start = async (w: World) => {
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 40; i++) await row(ctx, "task_comments", { author: "x" }); });
    await due(w.t);
    return conv;
  };

  test("a child session that appeared between two passes keeps the session", async () => {
    const w = await setup();
    const conv = await start(w);
    expect(await pass(w, 20)).toBe("more");
    expect((await rowOf(w.t, conv)).trace_scan).toBeDefined();
    await insert(w, "conversations", { user_id: w.me, session_id: "child", parent_conversation_id: conv });
    let outcome = await pass(w, 20);
    for (let i = 0; outcome === "more" && i < 100; i++) outcome = await pass(w, 20);
    expect(outcome).toBe("permanent");
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "child_session" });
  });

  test("an agent that runs when the check ends is busy, and the next look starts the check over", async () => {
    const w = await setup();
    const conv = await start(w);
    expect(await pass(w, 20)).toBe("more");
    await live(w, conv, "working");
    let outcome = await pass(w, 20);
    for (let i = 0; outcome === "more" && i < 100; i++) outcome = await pass(w, 20);
    expect(outcome).toBe("busy");
    expect((await rowOf(w.t, conv)).trace_scan).toBeUndefined();
    expect(await phase(w.t, conv)).toBe("expired");
  });
});

describe("the scrub of project memory", () => {
  test("rows deleted inside the run it pages do not make it skip any: 150 rows under one path, all of them supported by the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other" });
    const kept: unknown[] = [];
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 150; i++) {
        // Rows 100-104 are ones a page that lost its place to the deletions would never read. Every third other row is the other session's.
        const own = i % 3 !== 1 || (i >= 100 && i < 105);
        const id = await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/repo", user_id: w.me, conversation_ids: own ? [conv] : [other] });
        if (!own) kept.push(id);
      }
    });
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const left = await w.t.run((ctx: any) => ctx.db.query("project_memory").collect());
    expect(left.map((r: any) => String(r._id)).sort()).toEqual(kept.map(String).sort());
    expect(left.every((r: any) => !r.conversation_ids.some((c: unknown) => String(c) === String(conv)))).toBe(true);
  });

  test("a row that other sessions share loses only this session's id, and the run is still read in full", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other" });
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 120; i++) await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/repo", user_id: w.me, conversation_ids: i % 2 ? [conv] : [conv, other] }); });
    await due(w.t);
    await sweep(w.t);
    const left = await w.t.run((ctx: any) => ctx.db.query("project_memory").collect());
    expect(left).toHaveLength(60);
    expect(left.every((r: any) => r.conversation_ids.length === 1 && String(r.conversation_ids[0]) === String(other))).toBe(true);
  });
});

describe("a message that had not synced before the expiry", () => {
  const send = (w: World, conv: Id<"conversations">, content: string, timestamp: number) =>
    w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ role: "user", content, timestamp }] } as any);

  test("is stored hidden with the session during the day, and Keep shows the whole transcript", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const expired = (await convOf(w.t, conv)).temporary_expired_at as number;
    expect((await send(w, conv, "typed while the laptop slept", expired - HOUR)).inserted).toBe(1);
    expect(await phase(w.t, conv)).toBe("expired");
    expect((await convOf(w.t, conv)).temporary_expired_at).toBe(expired);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    const kept = await convOf(w.t, conv);
    expect(kept.temporary_expired_at).toBeUndefined();
    const messages = await w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect());
    expect(messages.map((m: any) => m.content)).toContain("typed while the laptop slept");
  });

  test("a newer one revives the session, and the one before the expiry stays in it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const expired = (await convOf(w.t, conv)).temporary_expired_at as number;
    await send(w, conv, "older", expired - HOUR);
    await send(w, conv, "newer", Date.now());
    expect(await phase(w.t, conv)).toBe("active");
    const messages = await w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect());
    expect(messages.map((m: any) => m.content)).toEqual(expect.arrayContaining(["older", "newer"]));
  });

  // What the composer of an expired, still open session says ("Sending brings it back, still temporary") is what the server does.
  test("a message sent into an open expired session brings it back, still temporary, with the day of grace gone", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await send(w, conv, "back again", Date.now());
    expect(await phase(w.t, conv)).toBe("active");
    const row = await w.t.run((ctx: any) => ctx.db.query("temporary_sessions").first());
    expect(row).toMatchObject({ conversation_id: conv, phase: "active" });
    expect(row.delete_at).toBeUndefined();
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
  });

  test("is purged with the rest by the delete, and a write after the delete is refused", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const expired = (await convOf(w.t, conv)).temporary_expired_at as number;
    await send(w, conv, "late", expired - HOUR);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect())).toEqual([]);
    await expect(send(w, conv, "after", expired - HOUR)).rejects.toThrow();
  });

  test("is refused once the delete has begun, with the refusal the daemon treats as final", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const expired = (await convOf(w.t, conv)).temporary_expired_at as number;
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { phase: "deleting" }); });
    await expect(send(w, conv, "mid delete", expired - HOUR)).rejects.toThrow(/Session deleted by its owner/);
    await expect(w.as(w.me).mutation(api.messages.addMessage, { conversation_id: conv, role: "user", content: "mid delete", timestamp: expired - HOUR } as any)).rejects.toThrow(/Session deleted by its owner/);
  });
});

describe("what a clean delete leaves", () => {
  test("no owner row, read grant, team owner or guest of the session survives, the runner's own included", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await insert(w, "session_owners", { conversation_id: conv, user_id: w.me, added_by: w.me, added_at: 1 });
    await insert(w, "conversation_read_grants", { conversation_id: conv, user_id: w.me, granted_by: w.me, source: "mention", created_at: 1 });
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other" });
    await insert(w, "session_owners", { conversation_id: other, user_id: w.me, added_by: w.me, added_at: 1 });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    for (const table of ["session_owners", "session_team_owners", "conversation_read_grants", "session_guests"]) {
      const rows = await w.t.run((ctx: any) => ctx.db.query(table).collect());
      expect(rows.filter((r: any) => String(r.conversation_id) === String(conv))).toEqual([]);
    }
    expect(await w.t.run((ctx: any) => ctx.db.query("session_owners").collect())).toHaveLength(1);
  });
});

describe("Delete now that ends busy", () => {
  test("keeps the queued turns, and lifts the hiding", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { agent_type: "codecast" });
    await live(w, conv, "working");
    const queued = await insert(w, "assistant_turns", { conversation_id: conv, user_id: w.me, status: "queued", cost_reserved_usd: 0 });
    expect(await deleteNow(w, conv)).toMatchObject({ status: "busy" });
    expect(await w.t.run((ctx: any) => ctx.db.get(queued))).toMatchObject({ status: "queued" });
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
    expect(await phase(w.t, conv)).toBe("active");
  });
});
