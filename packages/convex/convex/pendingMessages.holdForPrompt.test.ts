import { describe, expect, test } from "bun:test";
import { getConversationPendingMessage, healAndNotifyStuckMessages, retryMessage, retryPendingMessageForUser, updateMessageStatus } from "./pendingMessages";
import { updateAgentStatus } from "./managedSessions";
import { makeFakeDb } from "./testDb";

// A machine message refused because the terminal waits for a human is HELD:
// re-pended without spending a retry, with the reason stamped for the sender's
// card. And an observed working status acks only a row whose paste the daemon
// verified — the pre-paste "injected" mark alone proves nothing. Both halves
// of the 49-minute stranded cast send on 2026-09-08.

const USER = "users_hold" as any;
const CONVERSATION = "conversations_hold" as any;

function setup(row: Record<string, unknown> = {}) {
  const db = makeFakeDb({
    users: [{ _id: USER }],
    conversations: [{ _id: CONVERSATION, user_id: USER, owner_device_id: "device", status: "active", has_pending_messages: true }],
    managed_sessions: [{ _id: "managed", user_id: USER, conversation_id: CONVERSATION, session_id: "session", agent_status: "idle", agent_status_updated_at: 100, last_heartbeat: 100 }],
    pending_messages: [{
      _id: "message", conversation_id: CONVERSATION, from_user_id: USER, owner_user_id: USER,
      content: "<session-message from=\"jxsrc01\">\nhello\n</session-message>", status: "injected", retry_count: 3, created_at: 1, ...row,
    }],
  });
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) },
    scheduler: { runAfter: async () => "scheduled" },
  } as any;
  return { db, ctx, row: () => db._tables.pending_messages[0] };
}

describe("hold for a human prompt", () => {
  test("a daemon's retry timer never moves a row failed as unconfirmed; a person's retry does", async () => {
    const f = setup({ status: "failed", delivery_disposition_reason: "unconfirmed", paste_verified_at: 50 });
    expect(await (retryMessage as any)._handler(f.ctx, { message_id: "message", device_id: "device" })).toMatchObject({ skipped: true });
    expect(f.row().status).toBe("failed");
    expect(await retryPendingMessageForUser(f.ctx, USER, CONVERSATION, { messageId: "message" })).toBe("pending");
    expect(f.row().delivery_disposition_reason).toBeUndefined();
  });

  test("a hold re-pends without spending a retry and stamps the reason", async () => {
    const f = setup({ paste_verified_at: 50 });
    await (retryMessage as any)._handler(f.ctx, { message_id: "message", device_id: "device", hold_reason: "waiting for a human answer in the terminal" });
    expect(f.row().status).toBe("pending");
    expect(f.row().retry_count).toBe(3);
    expect(f.row().delivery_disposition_reason).toBe("waiting for a human answer in the terminal");
    expect(f.row().paste_verified_at).toBeUndefined();
  });

  test("an ordinary retry still spends one and clears a stale hold reason", async () => {
    const f = setup({ delivery_disposition_reason: "waiting for a human answer in the terminal" });
    await (retryMessage as any)._handler(f.ctx, { message_id: "message", device_id: "device" });
    expect(f.row().status).toBe("pending");
    expect(f.row().retry_count).toBe(4);
    expect(f.row().delivery_disposition_reason).toBeUndefined();
  });

  test("the sender's card can read the hold reason", async () => {
    const f = setup({ status: "pending", delivery_disposition_reason: "waiting for a human answer in the terminal" });
    const status = await (getConversationPendingMessage as any)._handler(f.ctx, { conversation_id: CONVERSATION });
    expect(status?.hold_reason).toBe("waiting for a human answer in the terminal");
  });

  // jx78gaw (2026-10-10): held for days behind a dialog nobody was shown.
  // The hold keeps the screen it was decided on for the card, and the
  // person's Send anyway drops the hold and marks the row to go past the check.
  test("a hold keeps the screen it was decided on, and the card can read it", async () => {
    const f = setup();
    await (retryMessage as any)._handler(f.ctx, { message_id: "message", device_id: "device", hold_reason: "waiting for a human answer in the terminal", hold_screen: "❯ 1. Yes\n  2. No" });
    expect(f.row().delivery_hold_screen).toBe("❯ 1. Yes\n  2. No");
    const status = await (getConversationPendingMessage as any)._handler(f.ctx, { conversation_id: CONVERSATION });
    expect(status?.hold_screen).toBe("❯ 1. Yes\n  2. No");
  });

  test("a released stop and send says when it became deliverable, so a window opened later counts from there", async () => {
    const f = setup({ status: "pending", queued: true, deliverable_at: 77 });
    const status = await (getConversationPendingMessage as any)._handler(f.ctx, { conversation_id: CONVERSATION });
    expect(status?.deliverable_at).toBe(77);
    expect(status?.inflight[0].deliverable_at).toBe(77);
  });

  test("Send anyway clears the hold and marks the row to go past the dialog check", async () => {
    const f = setup({ status: "pending", delivery_disposition_reason: "waiting for a human answer in the terminal", delivery_hold_screen: "❯ 1. Yes" });
    expect(await retryPendingMessageForUser(f.ctx, USER, CONVERSATION, { messageId: "message", force: true })).toBe("pending");
    expect(f.row().delivery_force).toBe(true);
    expect(f.row().delivery_disposition_reason).toBeUndefined();
    expect(f.row().delivery_hold_screen).toBeUndefined();
  });

  test("a dialog hold is dropped once no daemon serves the session, and kept while one does", async () => {
    const held = { status: "pending", delivery_disposition_reason: "waiting for a human answer in the terminal", delivery_hold_screen: "❯ 1. Yes" };
    const live = setup(held);
    await healAndNotifyStuckMessages(live.ctx, 110);
    expect(live.row().delivery_disposition_reason).toBe("waiting for a human answer in the terminal");

    const offline = setup(held);
    await healAndNotifyStuckMessages(offline.ctx, 100 + 60 * 60_000);
    expect(offline.row().status).toBe("pending");
    expect(offline.row().delivery_disposition_reason).toBeUndefined();
    expect(offline.row().delivery_hold_screen).toBeUndefined();
  });
});

describe("paste verification and the status ack", () => {
  test("only a verified injected write stamps paste_verified_at", async () => {
    const f = setup({ status: "pending" });
    await (updateMessageStatus as any)._handler(f.ctx, { message_id: "message", status: "injected", device_id: "device" });
    expect(f.row().status).toBe("injected");
    expect(f.row().paste_verified_at).toBeUndefined();
    await (updateMessageStatus as any)._handler(f.ctx, { message_id: "message", status: "injected", device_id: "device", paste_verified: true });
    expect(typeof f.row().paste_verified_at).toBe("number");
  });

  test("an observed working status never acks injected messages without a transcript echo", async () => {
    const unverified = setup();
    await (updateAgentStatus as any)._handler(unverified.ctx, { conversation_id: CONVERSATION, agent_status: "working", client_ts: 200 });
    expect(unverified.row().status).toBe("injected");
    expect(unverified.db._tables.conversations[0].has_pending_messages).toBe(true);

    const verified = setup({ paste_verified_at: 150 });
    await (updateAgentStatus as any)._handler(verified.ctx, { conversation_id: CONVERSATION, agent_status: "working", client_ts: 200 });
    expect(verified.row().status).toBe("injected");
    expect(verified.row().delivered_at).toBeUndefined();
    expect(verified.db._tables.conversations[0].has_pending_messages).toBe(true);
  });
});
