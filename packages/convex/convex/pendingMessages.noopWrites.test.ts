import { describe, expect, test } from "bun:test";
import { resetConversationPendingMessages, retryMessage, updateMessageStatus } from "./pendingMessages";
import { makeFakeDb } from "./testDb";

// ct-101300: on prod, retryMessage and updateMessageStatus wrote 16.8 GB in
// 48h, 2.5M calls at ~6.7 KB each, because every patch rewrites the whole
// pending_messages row (content and hold screen included). A call that leaves
// the row as it is writes nothing.

const USER = "users_noop" as any;
const CONVERSATION = "conversations_noop" as any;
const SCREEN = "❯ 1. Yes\n  2. No\n".repeat(300);
const HOLD = "waiting for terminal input confirmation";

function setup(fields: Record<string, unknown> = {}) {
  const db = makeFakeDb({
    users: [{ _id: USER }],
    conversations: [{ _id: CONVERSATION, user_id: USER, owner_device_id: "device", status: "active", has_pending_messages: true }],
    pending_messages: [{
      _id: "message", conversation_id: CONVERSATION, from_user_id: USER, owner_user_id: USER,
      content: `<session-message from="jxsrc01">\n${"x".repeat(6000)}\n</session-message>`, status: "pending", retry_count: 2, created_at: 1, ...fields,
    }],
  }, { strictPatch: true });
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) },
    scheduler: { runAfter: async () => "scheduled" },
  } as any;
  const rowWrites = () => db._patched.filter((p: any) => p._id === "message");
  const row = () => db._tables.pending_messages[0];
  return { ctx, row, rowWrites, bytes: () => rowWrites().length * JSON.stringify(row()).length };
}

const retry = (ctx: any, args: Record<string, unknown> = {}) => (retryMessage as any)._handler(ctx, { message_id: "message", device_id: "device", ...args });
const status = (ctx: any, args: Record<string, unknown>) => (updateMessageStatus as any)._handler(ctx, { message_id: "message", device_id: "device", ...args });

describe("pending message writes that change nothing", () => {
  test("a hold re-pend on a row already held with the same reason and screen writes nothing", async () => {
    const f = setup({ delivery_disposition_reason: HOLD, delivery_hold_screen: SCREEN });
    for (let i = 0; i < 10; i++) expect(await retry(f.ctx, { hold_reason: HOLD, hold_screen: SCREEN })).toMatchObject({ success: true, skipped: false });
    expect(f.rowWrites()).toHaveLength(0);
    expect(f.row()).toMatchObject({ status: "pending", retry_count: 2, delivery_disposition_reason: HOLD, delivery_hold_screen: SCREEN });
  });

  test("a hold whose screen changed is written", async () => {
    const f = setup({ delivery_disposition_reason: HOLD, delivery_hold_screen: SCREEN });
    await retry(f.ctx, { hold_reason: HOLD, hold_screen: "a new screen" });
    expect(f.rowWrites()).toHaveLength(1);
    expect(f.row().delivery_hold_screen).toBe("a new screen");
  });

  // retry_count is the daemon's backoff rung (its scan schedules from the
  // row's count), so an ordinary retry still spends one even on a row that
  // never left pending.
  test("an ordinary retry on a still-pending row spends a retry", async () => {
    const f = setup();
    await retry(f.ctx);
    expect(f.rowWrites()).toHaveLength(1);
    expect(f.row().retry_count).toBe(3);
  });

  test("a repeated injected mark writes once, and keeps the first paste stamp", async () => {
    const f = setup();
    await status(f.ctx, { status: "injected" });
    await status(f.ctx, { status: "injected", paste_verified: true });
    const stamped = f.row().paste_verified_at;
    expect(typeof stamped).toBe("number");
    for (let i = 0; i < 10; i++) {
      expect(await status(f.ctx, { status: "injected", paste_verified: i % 2 === 0 })).toMatchObject({ success: true, skipped: false });
    }
    expect(f.rowWrites()).toHaveLength(2);
    expect(f.row().paste_verified_at).toBe(stamped);
  });

  test("a status report that clears delivered_at is written", async () => {
    const f = setup({ status: "injected", delivered_at: 5 });
    await status(f.ctx, { status: "injected" });
    expect(f.rowWrites()).toHaveLength(1);
    expect(f.row().delivered_at).toBeUndefined();
  });

  test("an unconfirmed row's late echo still drops its reason", async () => {
    const f = setup({ status: "failed", delivery_disposition_reason: "unconfirmed", paste_verified_at: 50 });
    await (updateMessageStatus as any)._handler(f.ctx, { message_id: "message", status: "failed" });
    expect(f.rowWrites()).toHaveLength(0);
    await (updateMessageStatus as any)._handler(f.ctx, { message_id: "message", status: "injected" });
    expect(f.rowWrites()).toHaveLength(1);
    expect(f.row().delivery_disposition_reason).toBeUndefined();
  });

  test("the resume reset re-pends only rows it changes", async () => {
    const f = setup({ status: "injected", retry_count: 0 });
    expect(await resetConversationPendingMessages(f.ctx, CONVERSATION)).toBe(1);
    expect(f.rowWrites()).toHaveLength(1);
    expect(f.row()).toMatchObject({ status: "pending", retry_count: 0 });
  });

  // The loop the daemon ran against a held pane, as the server sees it: the
  // pre-paste mark, then the hold re-pend, repeated. The mark and the re-pend
  // each change the row, so they are written; the duplicates around them are not.
  test("write count for one held cycle with its duplicate calls", async () => {
    const f = setup({ delivery_disposition_reason: HOLD, delivery_hold_screen: SCREEN });
    for (let cycle = 0; cycle < 5; cycle++) {
      await status(f.ctx, { status: "injected" });
      await status(f.ctx, { status: "injected" });
      await retry(f.ctx, { hold_reason: HOLD, hold_screen: SCREEN });
      await retry(f.ctx, { hold_reason: HOLD, hold_screen: SCREEN });
    }
    console.log(`[ct-101300] held cycles x5 with duplicates: ${f.rowWrites().length} row writes, ${f.bytes()} bytes`);
    expect(f.rowWrites()).toHaveLength(10);
  });
});
