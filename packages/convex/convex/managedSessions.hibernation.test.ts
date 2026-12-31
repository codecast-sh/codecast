import { describe, expect, test } from "bun:test";
import { heartbeat, updateAgentStatus, reapStaleManagedSessions, REAP_PAGE_SIZE, REAP_WATERMARK_KEY } from "./managedSessions";
import { performListActiveSessions } from "./managedSessionsList";
import { makeFakeDb } from "./testDb";

function fixture(overrides: Record<string, unknown> = {}) {
  const db = makeFakeDb({
    users: [{ _id: "owner" }],
    authSessions: [{ _id: "auth-session", userId: "owner", expirationTime: Date.now() + 60_000 }],
    conversations: [{ _id: "conv", user_id: "owner", session_id: "session", has_pending_messages: true }],
    managed_sessions: [{ _id: "managed", user_id: "owner", conversation_id: "conv", session_id: "session", agent_status: "working", agent_status_updated_at: 100, last_heartbeat: 100, ...overrides }],
    pending_messages: [{ _id: "message", conversation_id: "conv", status: "injected" }],
  });
  const scheduled: unknown[] = [];
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner|auth-session" }) }, scheduler: { runAfter: async (...args: unknown[]) => { scheduled.push(args); } } };
  const write = (agent_status: string, client_ts?: number, extra = {}) =>
    (updateAgentStatus as any)._handler(ctx, { conversation_id: "conv", agent_status, client_ts, ...extra });
  return { db, ctx, write, scheduled, row: () => db._tables.managed_sessions[0] };
}

describe("hibernation status mutation ordering", () => {
  test("old park cannot restore a stamp after newer wake", async () => {
    const f = fixture({ agent_status: "hibernated", hibernated_at: 100 });
    expect(await f.write("connected", 300, { hibernated_at: null })).toEqual({ applied: true });
    expect(await f.write("hibernated", 200, { hibernated_at: 200 })).toEqual({ applied: false, reason: "stale_status" });
    expect(f.row().agent_status).toBe("connected");
    expect(f.row().hibernated_at).toBeUndefined();
  });

  // A restarted daemon clears a park it may not remember making, knowing only
  // that the pane is up. It used to send "connected", which filed every
  // recovered dormant row as Working, then Needs You (jx7ej8v, 2026-12-15).
  test("a wake with no status keeps a settled row's status and clears the stamp", async () => {
    const f = fixture({ agent_status: "dormant", agent_status_updated_at: 100, agent_status_write_at: 100, hibernated_at: 50 });
    expect(await f.write(undefined as unknown as string, 300, { hibernated_at: null })).toEqual({ applied: true });
    expect(f.row()).toMatchObject({ agent_status: "dormant", agent_status_updated_at: 100, agent_status_write_at: 100, last_heartbeat: 100 });
    expect(f.row().hibernated_at).toBeUndefined();
    expect(f.scheduled).toEqual([]);
  });

  test("a wake with no status reads a parked row as connected", async () => {
    const f = fixture({ agent_status: "hibernated", hibernated_at: 100 });
    expect(await f.write(undefined as unknown as string, 300, { hibernated_at: null })).toEqual({ applied: true });
    expect(f.row().agent_status).toBe("connected");
    expect(f.row().hibernated_at).toBeUndefined();
  });

  test("active reassertion advances ordering without resetting dwell time", async () => {
    const f = fixture();
    await f.write("working", 300, { presumed: true });
    expect(f.row().agent_status_updated_at).toBe(100);
    expect(f.row().agent_status_write_at).toBe(300);
    expect((await f.write("hibernated", 200, { hibernated_at: 200 })).applied).toBe(false);
    expect(f.row().agent_status).toBe("working");
    expect(f.row().hibernated_at).toBeUndefined();
  });

  test("stale observed wake changes no payload, heartbeat, schedule or message acknowledgment", async () => {
    const f = fixture();
    await f.write("hibernated", 300, { hibernated_at: 300, permission_mode: "plan", open_tasks: [] });
    const before = structuredClone(f.row());
    const scheduledBefore = [...f.scheduled];
    expect((await f.write("working", 200, { hibernated_at: null, permission_mode: "default", open_tasks: [{ id: "stale", kind: "background" }] })).applied).toBe(false);
    expect(f.row()).toEqual(before);
    expect(f.db._tables.pending_messages[0].status).toBe("injected");
    expect(f.db._tables.conversations[0].has_pending_messages).toBe(true);
    expect(f.scheduled).toEqual(scheduledBefore);
  });

  test("first applied status wins conflicting equal timestamps; identical retry succeeds", async () => {
    for (const first of ["hibernated", "connected"]) {
      const f = fixture();
      await f.write(first, 300, { hibernated_at: first === "hibernated" ? 300 : null });
      expect((await f.write(first === "hibernated" ? "connected" : "hibernated", 300)).applied).toBe(false);
      expect((await f.write(first, 300)).applied).toBe(true);
      expect(f.row().agent_status).toBe(first);
    }
  });

  test("legacy rows and absent client timestamps remain accepted", async () => {
    const f = fixture({ agent_status_updated_at: undefined });
    expect((await f.write("hibernated", undefined, { hibernated_at: 123 })).applied).toBe(true);
    expect(f.row().hibernated_at).toBe(123);
    expect(f.row().agent_status_write_at).toBeGreaterThan(0);
  });

  test("missing and foreign managed rows do not acknowledge persistence", async () => {
    const f = fixture({ user_id: "other" });
    expect(await f.write("hibernated", 300)).toEqual({ applied: false, reason: "not_owner" });
    f.db._tables.managed_sessions = [];
    expect(await f.write("hibernated", 300)).toEqual({ applied: false, reason: "missing_session" });
  });

  test("heartbeat reassertion participates in ordering without resetting dwell", async () => {
    const f = fixture();
    await (heartbeat as any)._handler(f.ctx, { session_id: "session", agent_status: "working", client_ts: 400 });
    expect(f.row().agent_status_updated_at).toBe(100);
    expect((await f.write("hibernated", 300, { hibernated_at: 300 })).applied).toBe(false);
    await f.write("hibernated", 500, { hibernated_at: 500 });
    await (heartbeat as any)._handler(f.ctx, { session_id: "session", agent_status: "working", client_ts: 450 });
    expect(f.row().agent_status).toBe("hibernated");
    expect(f.row().hibernated_at).toBe(500);
  });

  test("stale reaper preserves parks that still wait and drops stopped rows with stale stamps", async () => {
    const f = fixture({ agent_status: "hibernated", hibernated_at: 10, last_heartbeat: Date.now() - 2 * 3600_000 });
    f.db._tables.managed_sessions.push({ _id: "dead", last_heartbeat: Date.now() - 2 * 3600_000, agent_status: "stopped", hibernated_at: 10 });
    expect(await (reapStaleManagedSessions as any)._handler(f.ctx, {})).toEqual({ deleted: 1, more: false });
    expect(f.row()._id).toBe("managed");
    const rows = await performListActiveSessions(f.ctx as any, "owner" as any);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agent_status: "hibernated", hibernated_at: 10, user_id: "owner" });
  });

  test("stale reaper deletes a page per pass and continues after the last heartbeat it read", async () => {
    const f = fixture({ last_heartbeat: Date.now() });
    const base = Date.now() - 2 * 3600_000;
    const total = REAP_PAGE_SIZE + 7;
    for (let i = 0; i < total; i++) {
      f.db._tables.managed_sessions.push({ _id: `dead${i}`, last_heartbeat: base + i, agent_status: "stopped" });
    }
    const reap = (args: object) => (reapStaleManagedSessions as any)._handler(f.ctx, args);
    expect(await reap({})).toEqual({ deleted: REAP_PAGE_SIZE, more: true });
    expect(f.scheduled).toHaveLength(1);
    const next = (f.scheduled[0] as unknown[])[2] as { cutoff: number; after: number };
    expect(next.after).toBe(base + REAP_PAGE_SIZE - 1);
    expect(await reap(next)).toEqual({ deleted: 7, more: false });
    expect(f.scheduled).toHaveLength(1);
    expect(f.db._tables.managed_sessions.map((r: any) => r._id)).toEqual(["managed"]);
  });

  test("a finished pass records its cutoff, and the next pass scans only from there", async () => {
    const f = fixture({ last_heartbeat: Date.now() });
    const reap = (args: object) => (reapStaleManagedSessions as any)._handler(f.ctx, args);
    const firstCutoff = Date.now() - 3 * 3600_000;
    expect(await reap({ cutoff: firstCutoff })).toEqual({ deleted: 0, more: false });
    const mark = () => f.db._tables.system_config.find((r: any) => r.key === REAP_WATERMARK_KEY)?.value;
    expect(mark()).toBe(String(firstCutoff));

    // Inside the 6h window but below the watermark: a pass already covered it, so the next one skips it.
    f.db._tables.managed_sessions.push({ _id: "below", last_heartbeat: firstCutoff - 3600_000, agent_status: "stopped" });
    f.db._tables.managed_sessions.push({ _id: "fresh", last_heartbeat: firstCutoff + 60_000, agent_status: "stopped" });
    expect(await reap({})).toEqual({ deleted: 1, more: false });
    const ids = f.db._tables.managed_sessions.map((r: any) => r._id);
    expect(ids).toContain("below");
    expect(ids).not.toContain("fresh");
    expect(Number(mark())).toBeGreaterThan(firstCutoff);
  });

  test("a pass that stops mid-range leaves the watermark where it was", async () => {
    const f = fixture({ last_heartbeat: Date.now() });
    const base = Date.now() - 2 * 3600_000;
    for (let i = 0; i < REAP_PAGE_SIZE + 1; i++) {
      f.db._tables.managed_sessions.push({ _id: `dead${i}`, last_heartbeat: base + i, agent_status: "stopped" });
    }
    expect(await (reapStaleManagedSessions as any)._handler(f.ctx, {})).toEqual({ deleted: REAP_PAGE_SIZE, more: true });
    expect((f.db._tables.system_config ?? []).length).toBe(0);
  });
});
