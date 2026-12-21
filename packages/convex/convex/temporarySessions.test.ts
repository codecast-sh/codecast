// Temporary sessions under convex-test: the flag, idle expiry, Keep, the day of
// grace, the one delete function, the traces that make a session permanent, and
// the tombstone. Rows are made from the schema's own validators, as the
// regulated delete's tests do.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { temporaryPlan } from "./lib/temporaryPurge";
import { DEFAULT_IDLE_MS, GRACE_MS } from "./lib/temporarySessions";
import { canOwnerOrTeamAccess } from "./privacy";
import { isDeletedSession } from "./lib/deletedSessions";
import { conversationFromSessionTrailer } from "./lib/gitRefs";
import { insertDecision } from "./decisions";
import { patchConversationVisibility } from "./lib/conversationVisibility";

import { HOUR, convOf, live, phase, row, rowOf, seedTree, setup, sweep, temporary, type Seeded, type World } from "./temporarySessions.testkit";

describe("marking", () => {
  test("a temporary session is locked private, owner only, and refused when something already points at it", async () => {
    const w = await setup();
    const conv = await temporary(w, HOUR / 2);
    const c = await convOf(w.t, conv);
    expect(c.is_private).toBe(true);
    expect(c.team_visibility).toBe("private");
    expect(await phase(w.t, conv)).toBe("active");

    const other = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "o", started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true }));
    await expect(w.as(w.mate).mutation(api.sessionDelete.markTemporary, { conversation_id: other })).rejects.toThrow();
    await w.t.run((ctx: any) => row(ctx, "tasks", { created_from_conversation: other }));
    await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: other })).rejects.toThrow(/task/);
  });
});

describe("idle expiry", () => {
  test("with the default setting a session idle for an hour expires and a fresher one does not", async () => {
    const w = await setup();
    const idle = await temporary(w, 2 * HOUR);
    const fresh = await temporary(w, HOUR / 2);
    await sweep(w.t);
    expect(await phase(w.t, idle)).toBe("expired");
    expect(await phase(w.t, fresh)).toBe("active");
    const r = await rowOf(w.t, idle);
    expect(r.delete_at - r.expired_at).toBe(GRACE_MS);
    expect(DEFAULT_IDLE_MS).toBe(HOUR);
  });

  test("a person's own setting decides how long idle is", async () => {
    const w = await setup();
    const conv = await temporary(w, 20 * 60_000);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    await w.as(w.me).mutation(api.sessionDelete.setTemporaryIdle, { idle_ms: 10 * 60_000 });
    expect(await w.as(w.me).query(api.sessionDelete.temporarySettings, {})).toMatchObject({ idle_ms: 10 * 60_000 });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await expect(w.as(w.me).mutation(api.sessionDelete.setTemporaryIdle, { idle_ms: 1000 })).rejects.toThrow();
  });

  test("nothing expires while the agent runs, on any machine, and the sweep takes it once the agent is done", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const beat = await live(w, conv, "working");
    await live(w, conv, "idle");
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    expect(await convOf(w.t, conv)).toMatchObject({ status: "active" });
    await w.t.run((ctx: any) => ctx.db.patch(beat, { agent_status: "hibernated" }));
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("the sweep never stops a hosted runner: a running turn keeps the session, and only Delete now stops it, then expires", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { agent_type: "codecast" });
    const turn = await w.t.run((ctx: any) => row(ctx, "assistant_turns", { conversation_id: conv, user_id: w.me, status: "running", started_at: Date.now() - 3 * HOUR }));
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "h", conversation_id: conv, user_id: w.me, pid: 0, started_at: 1, last_heartbeat: Date.now(), agent_status: "working", hosted: true }));
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    expect((await w.t.run((ctx: any) => ctx.db.get(turn))).status).toBe("running");
    // Even a runner whose heartbeat went quiet: a running turn is a turn, however long it has been quiet.
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("managed_sessions").collect()) await ctx.db.patch(m._id, { last_heartbeat: 1 }); });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    expect((await w.t.run((ctx: any) => ctx.db.get(turn))).status).toBe("running");
    expect(await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv })).toMatchObject({ status: "expired" });
    expect((await w.t.run((ctx: any) => ctx.db.get(turn))).status).not.toBe("running");
  });

  test("a blocked prompt and a working heartbeat that went quiet both stay busy (the machine may be offline mid-turn), a quiet idle one does not", async () => {
    const w = await setup();
    const blocked = await temporary(w, 3 * HOUR);
    await live(w, blocked, "permission_blocked");
    const quiet = await temporary(w, 3 * HOUR);
    await live(w, quiet, "working", 10 * 60_000);
    const parked = await temporary(w, 3 * HOUR);
    await live(w, parked, "idle", 10 * 60_000);
    await sweep(w.t);
    expect(await phase(w.t, blocked)).toBe("active");
    expect(await phase(w.t, quiet)).toBe("active");
    expect(await phase(w.t, parked)).toBe("expired");
  });

  test("an expired session is hidden from its owner and the team, listed for its owner, and stores an old line hidden with it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const c = await convOf(w.t, conv);
    expect(c.temporary_expired_at).toBeGreaterThan(0);
    expect(c.inbox_killed_at).toBeGreaterThan(0);
    await w.t.run(async (ctx: any) => {
      expect(await canOwnerOrTeamAccess(ctx, w.me, c)).toBe(false);
      expect(await canOwnerOrTeamAccess(ctx, w.mate, c)).toBe(false);
      expect(await isDeletedSession(ctx, w.me, c.session_id)).toBe(true);
    });
    const listed = await w.as(w.me).query(api.sessionDelete.listRecentlyExpired, {});
    expect(listed.map((r: any) => r.conversation_id)).toEqual([conv]);
    expect(await w.as(w.mate).query(api.sessionDelete.listRecentlyExpired, {})).toEqual([]);
    const tomb = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, {});
    expect(tomb.expired.map((r: any) => r.session_id)).toEqual([c.session_id]);

    const res = await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ role: "user", content: "an old line a re-scan found", timestamp: Date.now() - 5 * HOUR }] } as any);
    expect(res.inserted).toBe(1);
    expect(await phase(w.t, conv)).toBe("expired");
    expect((await convOf(w.t, conv)).temporary_expired_at).toBe(c.temporary_expired_at);
    await expect(w.as(w.me).mutation(api.conversations.createConversation, { user_id: w.me, agent_type: "claude_code", session_id: c.session_id } as any)).rejects.toThrow(/deleted/);
  });
});

describe("Keep and Delete now", () => {
  test("Keep during the day of grace makes it an ordinary session again", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    const c = await convOf(w.t, conv);
    expect(c.temporary_expired_at).toBeUndefined();
    expect(c.inbox_killed_at).toBeUndefined();
    expect(c.status).toBe("active");
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "kept" });
    await w.t.run(async (ctx: any) => expect(await canOwnerOrTeamAccess(ctx, w.me, c)).toBe(true));
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("permanent");
    await expect(w.as(w.mate).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv })).rejects.toThrow();
  });

  test("Keep while idle stops the clock for good", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toMatchObject({ status: "active" });
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
  });

  test("Delete now skips the idle wait but not the day of grace, and never an agent that runs", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    const beat = await live(w, conv, "working");
    expect(await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv })).toMatchObject({ status: "busy" });
    expect(await phase(w.t, conv)).toBe("active");
    await w.t.run((ctx: any) => ctx.db.patch(beat, { agent_status: "idle" }));
    const res = await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv });
    expect(res.status).toBe("expired");
    expect(res.delete_at).toBeGreaterThan(Date.now() + GRACE_MS - 60_000);
    expect(await convOf(w.t, conv)).not.toBeNull();
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
  });
});

describe("the hard delete", () => {
  test("a day after expiry one function deletes every derived row, tombstones the session, and keeps the spend", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const sessionId = (await convOf(w.t, conv)).session_id;
    const seeded: Seeded[] = [];
    // The delete's own plan: it leaves out every trace (a grant, a commit, a page), since a session with one is never deleted.
    // A message of its own still queued would be a trace too, so the seeded ones are delivered.
    await w.t.run(async (ctx: any) => seedTree(ctx, temporaryPlan([sessionId]), { _id: conv, user_id: w.me }, new Map(), seeded, { pending_messages: { status: "delivered" }, session_owners: { user_id: w.me }, conversation_read_grants: { user_id: w.me }, entity_subscriptions: { user_id: w.me } }));
    expect(new Set(seeded.map((s) => s.table)).size).toBeGreaterThan(45);
    const day = Date.UTC(2026, 11, 1);
    await w.t.run((ctx: any) => row(ctx, "usage_pending", { conversation_id: conv, day_start: day, token_hours: [...Array(24)].map((_, i) => (i === 3 ? 700 : 0)), spend_hours: [...Array(24)].map((_, i) => (i === 3 ? 2.5 : 0)) }));
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "expired" });
    // Inside the day nothing goes.
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();

    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { delete_at: Date.now() - 1000 }); });
    await sweep(w.t);

    expect(await convOf(w.t, conv)).toBeNull();
    expect(await rowOf(w.t, conv)).toBeNull();
    const alive = await w.t.run(async (ctx: any) => { const a: string[] = []; for (const s of seeded) if (await ctx.db.get(s.id)) a.push(s.table); return a; });
    expect(alive).toEqual([]);
    await w.t.run(async (ctx: any) => {
      expect(await isDeletedSession(ctx, w.me, sessionId)).toBe(true);
      const usage = await ctx.db.query("user_usage_daily").collect();
      expect(usage.reduce((n: number, r: any) => n + r.spend_hours.reduce((a: number, b: number) => a + b, 0), 0)).toBeCloseTo(2.5);
      expect(usage.reduce((n: number, r: any) => n + r.token_hours.reduce((a: number, b: number) => a + b, 0), 0)).toBe(700);
    });
    await expect(w.as(w.me).mutation(api.conversations.createConversation, { user_id: w.me, agent_type: "claude_code", session_id: sessionId } as any)).rejects.toThrow(/deleted/);
    const deleted: string[] = [];
    for (let cursor: string | undefined, i = 0; i < 5; i++) {
      const page: any = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, cursor ? { cursor } : {});
      deleted.push(...page.deleted.map((r: any) => r.session_id));
      if (!page.next) break;
      cursor = page.next;
    }
    expect(deleted).toContain(sessionId);
  });

  test("a trace that appears during the day keeps the session instead of deleting it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => {
      await row(ctx, "docs", { conversation_id: conv, user_id: w.me });
      const r = await ctx.db.query("temporary_sessions").first();
      await ctx.db.patch(r._id, { delete_at: Date.now() - 1000 });
    });
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
  });
});

describe("what makes a session permanent", () => {
  const swept: Array<[string, (w: World, conv: Id<"conversations">) => Promise<unknown>]> = [
    ["child_session", (w, conv) => w.t.run((ctx: any) => row(ctx, "conversations", { parent_conversation_id: conv, user_id: w.me, session_id: "child" }))],
    ["subagent", (w, conv) => w.t.run((ctx: any) => row(ctx, "conversations", { parent_conversation_id: conv, is_subagent: true, user_id: w.me, session_id: "sub" }))],
    ["task", (w, conv) => w.t.run((ctx: any) => row(ctx, "tasks", { created_from_conversation: conv }))],
    ["plan", (w, conv) => w.t.run((ctx: any) => row(ctx, "plans", { created_from_conversation_id: conv }))],
    ["doc", (w, conv) => w.t.run((ctx: any) => row(ctx, "docs", { conversation_id: conv }))],
    ["page", (w, conv) => w.t.run((ctx: any) => row(ctx, "artifacts", { session_conversation_id: conv }))],
    ["share", (w, conv) => w.t.run((ctx: any) => ctx.db.patch(conv, { share_token: "tok" }))],
  ];
  for (const [reason, trace] of swept) {
    test(`${reason}: the sweep makes it permanent, records why, and does not expire it`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await trace(w, conv);
      await sweep(w.t);
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });
      expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
      expect(await w.as(w.me).query(api.sessionDelete.temporaryState, { conversation_id: conv })).toMatchObject({ phase: "permanent", permanent_reason: reason, notice: true });
      await w.as(w.me).mutation(api.sessionDelete.dismissTemporaryNotice, { conversation_id: conv });
      expect(await w.as(w.me).query(api.sessionDelete.temporaryState, { conversation_id: conv })).toMatchObject({ notice: false });
    });
  }

  test("a commit with the session trailer makes it permanent at once, even when the link is refused", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.t.run((ctx: any) => conversationFromSessionTrailer(ctx, `fix\n\nCodecast-Session: ${conv}`, { teamId: w.team }));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "commit" });
  });

  test("a decision recorded from it makes it permanent at once", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.t.run(async (ctx: any) => insertDecision(ctx, w.me, { title: "Use X", rationale: "because" }, await ctx.db.get(conv)));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "decision" });
  });

  test("sharing it with the team makes it permanent at once", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.t.run(async (ctx: any) => patchConversationVisibility(ctx, await ctx.db.get(conv), { is_private: false, team_visibility: "full" }));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "share" });
  });

  test("Delete now on a session something points at makes it permanent instead", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.t.run((ctx: any) => row(ctx, "plans", { created_from_conversation_id: conv }));
    expect(await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv })).toMatchObject({ status: "permanent", reason: "plan" });
  });
});

describe("hidden from the lists", () => {
  test("the owner's closed list and inbox no longer carry an expired session, and Keep brings it back", async () => {
    const w = await setup();
    const gone = await temporary(w, 3 * HOUR, { title: "Gone soon", message_count: 4 });
    const stays = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "stay", started_at: 1, updated_at: Date.now() - 3 * HOUR, message_count: 4, status: "active", is_private: true, title: "Ordinary" }));
    await sweep(w.t);
    const ids = async () => {
      const r: any = await w.as(w.me).query(api.conversations.listInboxSessions, {} as any);
      const rows: any[] = Array.isArray(r) ? r : (r?.sessions ?? r?.conversations ?? r?.rows ?? []);
      return rows.map((c: any) => String(c._id ?? c.conversation_id));
    };
    const before = await ids();
    expect(before).toContain(String(stays));
    expect(before).not.toContain(String(gone));
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: gone });
    expect(await ids()).toContain(String(gone));
  });
});
