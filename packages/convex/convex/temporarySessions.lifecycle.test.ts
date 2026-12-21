// The temporary-session state machine's edges: a rebound session id, a delete that has started, work during the
// day of grace, what a Keep restores, a purge chain the sweep leaves alone, and what counts as busy.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { GRACE_MS, deleteTemporarySessionRows } from "./lib/temporarySessions";
import { isDeletedSession } from "./lib/deletedSessions";
import { makePermanent } from "./lib/accessKeys";
import { HOUR, convOf, live, phase, row, rowOf, setup, sweep, temporary } from "./temporarySessions.testkit";

const due = (t: any) => t.run(async (ctx: any) => { for (const r of await ctx.db.query("temporary_sessions").collect()) await ctx.db.patch(r._id, { delete_at: Date.now() - 1000 }); });
const reread = (w: any, sessionId: string) => w.as(w.me).mutation(api.conversations.createConversation, { user_id: w.me, agent_type: "claude_code", session_id: sessionId } as any);

describe("a session id that changes under a temporary session", () => {
  test("a web or phone start's stub id is rebound to the real one: the real id is refused during the grace day and after the delete", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-from-the-phone" });
    await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "real-agent-session" }));
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    expect(await rowOf(w.t, conv)).toMatchObject({ session_id: "real-agent-session", earlier_session_ids: ["stub-from-the-phone"] });
    await w.t.run(async (ctx: any) => {
      expect(await isDeletedSession(ctx, w.me, "real-agent-session")).toBe(true);
    });
    await expect(reread(w, "real-agent-session")).rejects.toThrow(/deleted/);

    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    await w.t.run(async (ctx: any) => {
      expect(await isDeletedSession(ctx, w.me, "real-agent-session")).toBe(true);
      expect(await isDeletedSession(ctx, w.me, "stub-from-the-phone")).toBe(true);
    });
    await expect(reread(w, "real-agent-session")).rejects.toThrow(/deleted/);
    await expect(reread(w, "stub-from-the-phone")).rejects.toThrow(/deleted/);
  });

  test("a rebind after the expiry is covered too: the conversation holding the id is what says it is expired, and the delete tombstones what it holds then", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-2" });
    await sweep(w.t);
    await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "real-2" }));
    await w.t.run(async (ctx: any) => expect(await isDeletedSession(ctx, w.me, "real-2")).toBe(true));
    await due(w.t);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => {
      expect(await isDeletedSession(ctx, w.me, "real-2")).toBe(true);
      expect(await isDeletedSession(ctx, w.me, "stub-2")).toBe(true);
    });
  });
});

describe("a delete that has started cannot be kept", () => {
  test("Keep between two passes is refused, and the purge goes on through the rows left", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 150; i++) await row(ctx, "messages", { conversation_id: conv, timestamp: 1 }); });
    await sweep(w.t);
    await due(w.t);
    // One small pass: the conversation row and its tombstone go, most messages stay.
    const first = await w.t.run(async (ctx: any) => deleteTemporarySessionRows(ctx, await ctx.db.query("temporary_sessions").first(), { left: 300 }));
    expect(first).toBe("more");
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await phase(w.t, conv)).toBe("deleting");
    const left = () => w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect().then((r: any[]) => r.length));
    expect(await left()).toBeGreaterThan(0);

    await expect(w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv })).rejects.toThrow(/being deleted/);
    expect(await w.t.run((ctx: any) => makePermanent(ctx, conv, "kept"))).toBe(false);
    expect(await phase(w.t, conv)).toBe("deleting");
    expect(await w.as(w.me).query(api.sessionDelete.temporaryState, { conversation_id: conv })).toMatchObject({ phase: "deleting" });

    // The sweep finds the half-deleted row and finishes it.
    await sweep(w.t);
    expect(await left()).toBe(0);
    expect(await rowOf(w.t, conv)).toBeNull();
  });
});

describe("work during the day of grace", () => {
  test("a message newer than the expiry brings the session back as a live temporary one, with its idle clock reset; an older one is stored without reviving it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { inbox_killed_at: 5 });
    await sweep(w.t);
    const c = await convOf(w.t, conv);
    expect(c.temporary_expired_at).toBeGreaterThan(0);
    const old = await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ role: "user", content: "old", timestamp: c.temporary_expired_at - HOUR }] } as any);
    expect(old.inserted).toBe(1);
    expect(await phase(w.t, conv)).toBe("expired");
    expect((await convOf(w.t, conv)).temporary_expired_at).toBe(c.temporary_expired_at);

    const fresh = await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ role: "user", content: "still working in the terminal", timestamp: Date.now() }] } as any);
    expect(fresh.inserted).toBe(1);
    const after = await convOf(w.t, conv);
    expect(after.temporary_expired_at).toBeUndefined();
    expect(after.inbox_killed_at).toBe(5);
    expect(after.status).toBe("active");
    expect(Date.now() - after.updated_at).toBeLessThan(60_000);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "active" });
    // Not expired again by the next sweep: the clock started over.
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    // And Keep, later, keeps what the person wrote.
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    expect((await convOf(w.t, conv)).message_count).toBeGreaterThan(3);
  });

  test("a session with a message written a moment ago is busy, an older one is not", async () => {
    const w = await setup();
    const recent = await temporary(w, 3 * HOUR);
    await w.t.run((ctx: any) => row(ctx, "messages", { conversation_id: recent, timestamp: Date.now() - 30_000 }));
    const older = await temporary(w, 3 * HOUR);
    await w.t.run((ctx: any) => row(ctx, "messages", { conversation_id: older, timestamp: Date.now() - 10 * 60_000 }));
    await sweep(w.t);
    expect(await phase(w.t, recent)).toBe("active");
    expect(await phase(w.t, older)).toBe("expired");
  });
});

describe("marking again", () => {
  test("a session something made permanent is not marked again, one the person Kept is", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.t.run((ctx: any) => makePermanent(ctx, conv, "decision"));
    await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv })).rejects.toThrow(/decision/);
    expect(await phase(w.t, conv)).toBe("permanent");

    const kept = await temporary(w, 60_000);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: kept });
    expect(await w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: kept })).toMatchObject({ phase: "active" });
  });
});

describe("Keep puts back what expiry changed, and nothing else", () => {
  test("a kill stamp that predates the expiry stays, and so does the status", async () => {
    const w = await setup();
    const before = await temporary(w, 3 * HOUR, { inbox_killed_at: 777, status: "completed" });
    const plain = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    expect((await convOf(w.t, plain)).inbox_killed_at).toBeGreaterThan(777);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: before });
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: plain });
    expect(await convOf(w.t, before)).toMatchObject({ inbox_killed_at: 777, status: "completed" });
    const p = await convOf(w.t, plain);
    expect(p.inbox_killed_at).toBeUndefined();
    expect(p.status).toBe("active");
    expect(p.temporary_expired_at).toBeUndefined();
  });
});

describe("the sweep and a purge chain", () => {
  test("a row whose purge is scheduled is not scheduled again by the next sweep", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await due(w.t);
    const first = await w.t.mutation(internal.sessionDelete.sweepTemporary, { phase: "expired" });
    const second = await w.t.mutation(internal.sessionDelete.sweepTemporary, { phase: "expired" });
    expect(first.purging).toBe(1);
    expect(second.purging).toBe(0);
    expect((await rowOf(w.t, conv)).purge_lease_until).toBeGreaterThan(Date.now());
  });

  test("every page of one sweep reads the clock it started with", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const r = await rowOf(w.t, conv);
    // Due at the sweep's bound, not yet at the real clock: only the bound can make the purge run.
    expect((await w.t.mutation(internal.sessionDelete.sweepTemporary, { phase: "expired" })).purging).toBe(0);
    expect((await w.t.mutation(internal.sessionDelete.sweepTemporary, { phase: "expired", bound: r.delete_at + 1 })).purging).toBe(1);
  });
});

describe("what keeps the sweep from expiring a session", () => {
  test("a session being placed on a cloud machine, or held for one, is busy", async () => {
    const w = await setup();
    const placing = await temporary(w, 3 * HOUR, { cloud_placement: "pending" });
    const held = await temporary(w, 3 * HOUR);
    await w.t.run((ctx: any) => row(ctx, "cast_machines", { user_id: w.me, held_conversation_ids: [held] }));
    await sweep(w.t);
    expect(await phase(w.t, placing)).toBe("active");
    expect(await phase(w.t, held)).toBe("active");
  });
});

describe("the delete's own bookkeeping", () => {
  test("its priority hears the session is gone", async () => {
    const w = await setup();
    const priority = await w.t.run((ctx: any) => row(ctx, "priorities", { session_count: 1, session_id: undefined, workspace: `user:${w.me}` }));
    const conv = await temporary(w, 3 * HOUR, { priority_id: priority });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await w.t.run((ctx: any) => ctx.db.get(priority))).toMatchObject({ session_count: 0, needs_rewrite: true });
  });

  test("in a regulated team the delete leaves a deletion record and an access log entry", async () => {
    const w = await setup();
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { regulated_data: true } }));
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const d = await w.t.run((ctx: any) => ctx.db.query("data_deletions").collect());
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ kind: "session", team_id: w.team, actor_user_id: w.me, target_id: String(conv), status: "done" });
    const log = await w.t.run((ctx: any) => ctx.db.query("access_log").collect());
    expect(log.filter((r: any) => r.action === "delete" && r.object_id === String(conv))).not.toHaveLength(0);
  });
});

describe("the daemon's batch lookup", () => {
  test("an expired session answers refused: deleted, in the grace day, instead of existing", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const sessionId = (await convOf(w.t, conv)).session_id;
    const ask = () => w.as(w.me).query(api.conversations.getMessageCountsForReconciliation, { session_ids: [sessionId] } as any);
    expect((await ask())[0]).toMatchObject({ conversation_id: conv });
    await sweep(w.t);
    expect((await ask())[0]).toMatchObject({ session_id: sessionId, conversation_id: "", refused: "deleted" });
  });
});
