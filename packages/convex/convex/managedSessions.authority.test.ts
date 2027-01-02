import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { registerManagedSession, updateSessionConversation, getPendingMessagesForSession, markMessageDelivered, isSessionManaged, updateAgentStatus, updateManagedSessionId, heartbeat, heartbeatBatch } from "./managedSessions";

const CALLER = "caller";
const OTHER = "other";
function fixture(runner = OTHER) {
  const db = makeFakeDb({
    conversations: [{ _id: "conv", session_id: "target", user_id: runner, owner_user_id: CALLER, team_id: "team", is_private: false, has_pending_messages: true }],
    managed_sessions: [{ _id: "managed", user_id: OTHER, conversation_id: "conv", session_id: "target", last_heartbeat: 0, pid: 1 }],
    devices: [{ _id: "dev", user_id: CALLER, device_id: "device", last_seen: Date.now() }],
    session_owners: [{ _id: "owner", user_id: CALLER, conversation_id: "conv" }],
    team_memberships: [{ _id: "membership", team_id: "team", user_id: CALLER }],
    pending_messages: [{ _id: "message", conversation_id: "conv", status: "pending", content: "private prompt" }],
  });
  return { db, auth: { getUserIdentity: async () => ({ subject: `${CALLER}|session` }) }, scheduler: { runAfter: async () => null } } as any;
}
function unchanged(ctx: any) {
  expect(ctx.db._patched).toEqual([]);
  expect(ctx.db._inserted).toEqual([]);
  expect(ctx.db._deleted).toEqual([]);
}

describe("managed session execution authority", () => {
  for (const session_id of ["new", "target"]) {
    for (const withDevice of [false, true]) {
      test(`foreign ${session_id} registration with device=${withDevice} has no effects`, async () => {
        const ctx = fixture();
        const result = await (registerManagedSession as any)._handler(ctx, {
          session_id, conversation_id: "conv", pid: 2, ...(withDevice ? { device_id: "device" } : {}),
        });
        expect(result.notOwner).toBe(true);
        unchanged(ctx);
      });
    }
  }
  test("omitting the conversation cannot reclaim a stale foreign registration", async () => {
    const ctx = fixture();
    expect((await (registerManagedSession as any)._handler(ctx, { session_id: "target", pid: 2 })).notOwner).toBe(true);
    unchanged(ctx);
  });
  test("a caller-owned target cannot disguise a foreign source session", async () => {
    const ctx = fixture();
    ctx.db._tables.conversations.push({ _id: "mine", user_id: CALLER, session_id: "mine" });
    expect((await (registerManagedSession as any)._handler(ctx, { session_id: "target", conversation_id: "mine", pid: 2 })).notOwner).toBe(true);
    unchanged(ctx);
  });
  test("a device this caller does not own never becomes the conversation's runner", async () => {
    const ctx = fixture(CALLER);
    await (registerManagedSession as any)._handler(ctx, { session_id: "new", conversation_id: "conv", pid: 2, device_id: "foreign" });
    expect(ctx.db._tables.conversations[0].owner_device_id).toBeUndefined();
  });

  // The daemon's first heartbeat is what creates the device row, and a boot or
  // an account switch can register a session before that beat lands. Throwing
  // there lost the session: it never registered, so nothing managed it.
  test("a session still registers when its device has not heartbeated yet", async () => {
    const ctx = fixture(CALLER);
    ctx.db._tables.devices.length = 0;
    await (registerManagedSession as any)._handler(ctx, { session_id: "fresh", conversation_id: "conv", pid: 2, device_id: "device" });
    const row = ctx.db._tables.managed_sessions.find((r: any) => r.session_id === "fresh");
    expect(row).toBeDefined();
    expect(row.user_id).toBe(CALLER);
    expect(ctx.db._tables.conversations[0].owner_device_id).toBeUndefined();
  });
  test("explicit runner transfer permits fresh-row takeover", async () => {
    const ctx = fixture(CALLER);
    ctx.db._tables.managed_sessions[0].last_heartbeat = Date.now();
    await (registerManagedSession as any)._handler(ctx, { session_id: "target", conversation_id: "conv", pid: 2, device_id: "device" });
    expect(ctx.db._tables.managed_sessions).toHaveLength(1);
    expect(ctx.db._tables.managed_sessions[0].user_id).toBe(CALLER);
  });
  test("relink checks the destination before deleting its registration", async () => {
    const ctx = fixture();
    ctx.db._tables.managed_sessions.push({ _id: "own", session_id: "own", user_id: CALLER });
    await expect((updateSessionConversation as any)._handler(ctx, { session_id: "own", conversation_id: "conv" })).rejects.toThrow("Unauthorized");
    unchanged(ctx);
  });
  test("a revoked runner cannot read prompts through its old registration", async () => {
    const ctx = fixture();
    ctx.db._tables.managed_sessions[0].user_id = CALLER;
    await expect((getPendingMessagesForSession as any)._handler(ctx, { session_id: "target" })).rejects.toThrow("Unauthorized");
    unchanged(ctx);
  });
  test("a foreign pending ID cannot be acknowledged", async () => {
    const ctx = fixture();
    await expect((markMessageDelivered as any)._handler(ctx, { message_id: "message" })).rejects.toThrow("Unauthorized");
    unchanged(ctx);
  });
  test("revoked status reporting cannot acknowledge injected messages", async () => {
    const ctx = fixture();
    ctx.db._tables.managed_sessions[0].user_id = CALLER;
    ctx.db._tables.pending_messages[0].status = "injected";
    ctx.db._tables.pending_messages[0].paste_verified_at = Date.now();
    expect(await (updateAgentStatus as any)._handler(ctx, { conversation_id: "conv", agent_status: "working" })).toEqual({ applied: false, reason: "not_owner" });
    unchanged(ctx);
  });
  test("the current runner reads and acknowledges its prompt", async () => {
    const ctx = fixture(CALLER);
    ctx.db._tables.managed_sessions[0].user_id = CALLER;
    expect(await (getPendingMessagesForSession as any)._handler(ctx, { session_id: "target" })).toHaveLength(1);
    expect(await (markMessageDelivered as any)._handler(ctx, { message_id: "message" })).toEqual({ success: true });
    expect(ctx.db._tables.pending_messages[0].status).toBe("delivered");
    expect(ctx.db._tables.conversations[0].has_pending_messages).toBe(false);
  });
});


describe("managed session process details and settled rows", () => {
  test("only the runner reads a session's process details", async () => {
    const foreign = fixture();
    expect(await (isSessionManaged as any)._handler(foreign, { conversation_id: "conv" })).toEqual({ managed: false });
    const own = fixture();
    own.db._tables.managed_sessions[0].user_id = CALLER;
    own.db._tables.managed_sessions[0].last_heartbeat = Date.now();
    expect(await (isSessionManaged as any)._handler(own, { conversation_id: "conv" })).toMatchObject({ managed: true, session_id: "target" });
  });
  test("a cancelled or fenced row is not flipped to delivered", async () => {
    const ctx = fixture(CALLER);
    ctx.db._tables.pending_messages[0].status = "cancelled";
    expect(await (markMessageDelivered as any)._handler(ctx, { message_id: "message" })).toEqual({ success: true, skipped: true });
    expect(ctx.db._tables.pending_messages[0].status).toBe("cancelled");
    ctx.db._tables.pending_messages[0].status = "pending";
    ctx.db._tables.pending_messages[0].delivery_protocol_version = 1;
    expect(await (markMessageDelivered as any)._handler(ctx, { message_id: "message" })).toEqual({ success: true, skipped: true });
    expect(ctx.db._tables.pending_messages[0].status).toBe("pending");
  });
});

describe("managed session identity and liveness", () => {
  test("a foreign session ID cannot be adopted by renaming an owned row", async () => {
    const ctx = fixture();
    ctx.db._tables.managed_sessions.push({ _id: "own", session_id: "own", user_id: CALLER });
    await expect((updateManagedSessionId as any)._handler(ctx, { old_session_id: "own", new_session_id: "target" })).rejects.toThrow("already registered");
    unchanged(ctx);
  });
  test("a revoked runner cannot renew or trigger effects through heartbeat", async () => {
    const ctx = fixture();
    ctx.db._tables.managed_sessions[0].user_id = CALLER;
    expect(await (heartbeat as any)._handler(ctx, { session_id: "target", agent_status: "working" })).toEqual({ found: false });
    expect(await (heartbeatBatch as any)._handler(ctx, { sessions: [{ session_id: "target", agent_status: "working" }] })).toMatchObject({ updated: 0 });
    unchanged(ctx);
  });
  test("a runner can relink its own session, and a session with a conversation keeps its ID", async () => {
    const ctx = fixture(CALLER);
    ctx.db._tables.managed_sessions[0].user_id = CALLER;
    await (updateSessionConversation as any)._handler(ctx, { session_id: "target", conversation_id: "conv" });
    await expect((updateManagedSessionId as any)._handler(ctx, { old_session_id: "target", new_session_id: "resumed" })).rejects.toThrow("already has a conversation");
    expect(ctx.db._tables.conversations[0].session_id).toBe("target");
    expect(ctx.db._tables.managed_sessions[0].session_id).toBe("target");
  });
});
