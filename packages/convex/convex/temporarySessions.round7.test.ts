// Fix round 7. A busy machine's evidence outlives the reaper, the last open pointers are found, and the delete
// writes its tombstone only once it knows it goes on.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { cliDocWriter } from "./lib/docBody";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { HOUR, convOf, live, phase, row, rowOf, setup, sweep, temporary, due, type World } from "./temporarySessions.testkit";

const kills = (w: World) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session"));
const bare = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));
const mark = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const refused = (reason: string) => new RegExp(`Something already points at this session \\(${reason}\\)`);
const reap = async (w: World) => { await w.t.mutation(internal.managedSessions.reapStaleManagedSessions, {}); };
const managed = (w: World) => w.t.run((ctx: any) => ctx.db.query("managed_sessions").collect());

describe("item 1: the reaper keeps the evidence of a busy temporary session", () => {
  for (const status of ["working", "permission_blocked"]) {
    test(`a two-hour-old ${status} row survives the reaper, so the session stays busy through a sweep`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await live(w, conv, status, 2 * HOUR);
      await reap(w);
      expect(await managed(w)).toHaveLength(1);
      await sweep(w.t);
      expect(await phase(w.t, conv)).toBe("active");
      expect(await kills(w)).toHaveLength(0);
    });
  }

  test("an expired session whose machine reports back stale and working stays through the reaper and the delete", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await live(w, conv, "working", 2 * HOUR);
    await reap(w);
    expect(await managed(w)).toHaveLength(1);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
  });

  test("the reaper still reaps what is not held: an ordinary session, an idle row, and a temporary session whose row says idle", async () => {
    const w = await setup();
    const plain = await bare(w);
    await live(w, plain, "working", 2 * HOUR);
    const idle = await temporary(w, 3 * HOUR);
    await live(w, idle, "idle", 2 * HOUR);
    await reap(w);
    expect(await managed(w)).toHaveLength(0);
  });

  test("a permanent temporary row does not hold it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    await live(w, conv, "working", 2 * HOUR);
    await reap(w);
    expect(await managed(w)).toHaveLength(0);
  });
});

describe("item 2: three indexed pointers that were left open", () => {
  test("a review comment sent to the session refuses the mark and keeps an active one", async () => {
    const w = await setup();
    const other = await bare(w);
    const target = await bare(w);
    await w.t.run((ctx: any) => row(ctx, "review_comments", { sent_to_conversation_id: target, conversation_id: other }));
    await expect(mark(w, target)).rejects.toThrow(refused("message"));
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run((ctx: any) => row(ctx, "review_comments", { sent_to_conversation_id: conv, conversation_id: other }));
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "message" });
  });

  test("a review comment answered in the session (decision_session_id) refuses the mark", async () => {
    const w = await setup();
    const other = await bare(w);
    const target = await bare(w);
    await w.t.run((ctx: any) => row(ctx, "review_comments", { decision_session_id: target, decision_waiting: true, conversation_id: other }));
    await expect(mark(w, target)).rejects.toThrow(refused("decision"));
  });

  test("a chat round whose floor it holds refuses the mark", async () => {
    const w = await setup();
    const target = await bare(w);
    await w.t.run((ctx: any) => row(ctx, "chat_messages", { round: { status: "open", floor_session_id: String(target), members: [], queue: [] } as any }));
    await expect(mark(w, target)).rejects.toThrow(refused("chat"));
  });

  test("the delete's last check finds each of them, and nothing is deleted", async () => {
    const w = await setup();
    const other = await bare(w);
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run((ctx: any) => row(ctx, "review_comments", { sent_to_conversation_id: conv, conversation_id: other }));
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect((await rowOf(w.t, conv))?.phase).toBe("permanent");
  });
});

describe("item 3: the tombstone is written only once the delete knows it goes on", () => {
  test("a pass that ends busy leaves no tombstone", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await due(w.t);
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").first())._id, { phase: "deleting" }));
    await live(w, conv, "working", 2 * HOUR);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect())).toHaveLength(0);
    const listed = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, {});
    expect(listed.deleted).toHaveLength(0);
  });
});

describe("item 4: a doc that names the session through its writer or an entry makes it permanent", () => {
  test("a CLI doc write from the session (cliDocWriter) and a comment entry from it", async () => {
    const w = await setup();
    const token = "e".repeat(64);
    await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 }));
    const a = await temporary(w, 60_000, { session_id: "sess-writer", short_id: "wr1" });
    await w.t.run(async (ctx: any) => cliDocWriter(ctx, w.me, "sess-writer"));
    expect(await rowOf(w.t, a)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
    const b = await temporary(w, 60_000, { session_id: "sess-entry", short_id: "en1" });
    const doc = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.me, team_id: w.team }));
    await w.t.mutation(api.docs.addComment, { api_token: token, id: doc, content: "a note", session_id: "sess-entry" } as any);
    expect(await rowOf(w.t, b)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
  });

  test("the delete's last check finds a doc by the writer's short id, which is what cliDocWriter stores", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { short_id: "wr9" });
    await sweep(w.t);
    await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.me, content_writer: { name: "claude", session: "wr9", at: 1 } }));
    await due(w.t);
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
  });
});

describe("item 5: a page of shares stays inside the read budget", () => {
  test("one share is read a page, so no more than its 25 messages are fetched before the budget is looked at", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    let gets = 0;
    await w.t.run(async (ctx: any) => {
      const other = await ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "o", started_at: 1, updated_at: 1, message_count: 1, status: "active", is_private: true });
      const message = await row(ctx, "messages", { conversation_id: other, role: "user", content: "x", timestamp: 1 });
      for (let i = 0; i < 5; i++) await row(ctx, "message_shares", { message_id: message, message_ids: Array.from({ length: 40 }, () => message) });
      const counted = { db: { query: ctx.db.query.bind(ctx.db), get: (id: any) => { gets++; return ctx.db.get(id); } } };
      const out = await fullTraceCheck(counted, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], { left: 200 }, undefined);
      expect(out.more).toBe(true);
    });
    expect(gets).toBeLessThan(40);
  });
});

describe("item 6: the delete reads the team's docs written since the session began, not the team's docs", () => {
  test("a teammate's docs last written before the session cost nothing", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 40; i++) await row(ctx, "docs", { user_id: w.mate, team_id: w.team, updated_at: 1 }); });
    await Bun.sleep(5);
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 2; i++) await row(ctx, "docs", { user_id: w.mate, team_id: w.team }); });
    const budget = { left: 3000 };
    await w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], budget, undefined));
    // Each doc is 10: the two newer ones and the owner's none, not forty more.
    expect(3000 - budget.left).toBeLessThan(200);
  });
  for (const how of ["writer", "entry"] as const) {
    test(`a teammate's older doc the session wrote into (${how}) before it was marked refuses the mark`, async () => {
      const w = await setup();
      const doc = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.mate, team_id: w.team, updated_at: 1 }));
      await Bun.sleep(5); // the doc is older than the session, and the write later than both
      const conv = await bare(w, { team_visibility: "private", short_id: "jxold01" });
      const session = (await convOf(w.t, conv)).session_id;
      await Bun.sleep(5);
      // Written from the session while it was ordinary: makePermanent had no row to act on.
      await w.t.run((ctx: any) => ctx.db.patch(doc, how === "writer"
        ? { content_writer: { name: "Me", session: "jxold01", at: Date.now() }, updated_at: Date.now() }
        : { entries: [{ type: "note", timestamp: Date.now(), content: "a note", session_id: session }], updated_at: Date.now() }));
      await expect(mark(w, conv)).rejects.toThrow(refused("doc"));
    });
  }
});

describe("nits: a row written for a session that was never temporary", () => {
  test("a commit stamp on an ordinary session shows the person nothing, and the session's own delete removes the row", async () => {
    const w = await setup();
    const conv = await bare(w);
    await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) });
    expect(await w.as(w.me).query(api.sessionDelete.temporaryState, { conversation_id: conv })).toBeNull();
    await expect(mark(w, conv)).rejects.toThrow(refused("commit"));
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: conv });
    expect(await rowOf(w.t, conv)).toBeNull();
  });

  test("a temporary session that turned permanent loses its row with an ordinary delete, an active one keeps it for the sweep", async () => {
    const w = await setup();
    const kept = await temporary(w, 3 * HOUR);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: kept });
    expect(await w.as(w.me).query(api.sessionDelete.temporaryState, { conversation_id: kept })).toMatchObject({ phase: "permanent" });
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: kept });
    expect(await rowOf(w.t, kept)).toBeNull();
    const active = await temporary(w, 60_000);
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: active });
    expect((await rowOf(w.t, active))?.phase).toBe("active");
    await sweep(w.t);
    expect(await rowOf(w.t, active)).toBeNull();
  });
});
