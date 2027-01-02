import { describe, expect, test } from "bun:test";
import { retryPendingMessageForUser, cancelPendingMessage, claimPendingMessageForDaemon, updatePendingMessageStatusForDaemon } from "./pendingMessages";
import { cancelPendingMessageForUser } from "./lib/cancelMessages";
import { makeFakeDb } from "./testDb";
import { dispatch } from "./dispatch";

function world(status = "undeliverable", message = {}, conversation = {}) {
  return { db: makeFakeDb({
    conversations: [{ _id: "conv", user_id: "owner", owner_device_id: "device", has_pending_messages: false, ...conversation }],
    pending_messages: [{ _id: "msg", conversation_id: "conv", from_user_id: "sender", owner_user_id: "owner", client_id: "client", content: "original", image_storage_ids: ["image"], status, retry_count: 12, ...message }],
  }) };
}

describe("explicit message retry", () => {
  test("requeues the same exhausted message and delivers through the daemon rail", async () => {
    const ctx = world();
    expect(await (dispatch as any)._handler({ ...ctx, auth: { getUserIdentity: async () => ({ subject: "sender|session" }) } }, {
      action: "retryPendingMessage", args: ["conv", { clientId: "client" }],
    })).toBe("pending");
    expect(await ctx.db.get("msg")).toMatchObject({ status: "pending", retry_count: 0, content: "original", image_storage_ids: ["image"] });
    expect((await ctx.db.get("conv")).has_pending_messages).toBe(true);
    const claimed = await claimPendingMessageForDaemon(ctx, "msg" as any, "owner" as any, "device");
    expect(claimed?._id).toBe("msg");
    await updatePendingMessageStatusForDaemon(ctx, "msg" as any, "owner" as any, "device", { status: "injected" });
    await updatePendingMessageStatusForDaemon(ctx, "msg" as any, "owner" as any, "device", { status: "delivered" });
    expect((await ctx.db.get("msg")).status).toBe("delivered");
    expect(ctx.db._inserted.filter((row: any) => row.table === "pending_messages")).toHaveLength(0);
  });

  test("the owner can retry a server-backed message by its exact id", async () => {
    expect(await retryPendingMessageForUser(world("failed"), "owner" as any, "conv" as any, { messageId: "msg" })).toBe("pending");
  });

  for (const status of ["injected", "delivered", "cancelled"]) {
    test(`preserves ${status} without risking another delivery`, async () => {
      const ctx = world(status);
      expect(await retryPendingMessageForUser(ctx, "owner" as any, "conv" as any, { messageId: "msg" })).toBe(status);
      expect(ctx.db._patched).toHaveLength(0);
    });
  }

  test("never retries a different message in the conversation", async () => {
    const ctx = world();
    expect(await retryPendingMessageForUser(ctx, "owner" as any, "conv" as any, { clientId: "other" })).toBe("not_found");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("rejects unrelated users and mismatched conversation ids", async () => {
    await expect(retryPendingMessageForUser(world(), "stranger" as any, "conv" as any, { messageId: "msg" })).rejects.toThrow("Unauthorized");
    await expect(retryPendingMessageForUser(world(), "owner" as any, "other" as any, { messageId: "msg" })).rejects.toThrow("conversation");
  });

  for (const [message, conversation] of [
    [{ delivery_protocol_version: 2 }, {}],
    [{}, { execution_protocol_state: "quiescing" }],
    [{}, { pending_api_error_kind: "safety" }],
    [{ kill_generation: 0 }, { pending_kill_generation: 1 }],
  ]) {
    test(`preserves delivery barriers ${JSON.stringify({ message, conversation })}`, async () => {
      const ctx = world("undeliverable", message, conversation);
      await expect(retryPendingMessageForUser(ctx, "owner" as any, "conv" as any, { messageId: "msg" })).rejects.toThrow();
      expect(ctx.db._patched).toHaveLength(0);
    });
  }
});

describe("explicit message cancel", () => {
  test("the sender can stop a queued message by client id", async () => {
    const ctx = world("pending", {}, { has_pending_messages: true });
    expect(await (dispatch as any)._handler({ ...ctx, auth: { getUserIdentity: async () => ({ subject: "sender|session" }) } }, {
      action: "cancelPendingMessage", args: ["conv", { clientId: "client" }],
    })).toBe("cancelled");
    expect(await ctx.db.get("msg")).toMatchObject({ status: "cancelled" });
    expect((await ctx.db.get("conv")).has_pending_messages).toBe(false);
  });

  test("the owner can cancel a server-backed message by its exact id", async () => {
    expect(await cancelPendingMessageForUser(world("failed"), "owner" as any, "conv" as any, { messageId: "msg" })).toBe("cancelled");
  });

  test("a delivered message is left alone", async () => {
    const ctx = world("delivered");
    expect(await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, { messageId: "msg" })).toBe("delivered");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("a second cancel is a no-op", async () => {
    const ctx = world("cancelled");
    expect(await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, { messageId: "msg" })).toBe("cancelled");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("the daemon's cancel says why it was skipped: a delivered row says delivered, a cancelled one cancelled", async () => {
    const as = (ctx: any) => ({ ...ctx, auth: { getUserIdentity: async () => ({ subject: "sender|session" }) } });
    const cancel = (ctx: any) => (cancelPendingMessage as any)._handler(as(ctx), { message_id: "msg" });
    const delivered = world("delivered");
    expect(await cancel(delivered)).toMatchObject({ success: true, skipped: true, status: "delivered" });
    const pending = world("pending", {}, { has_pending_messages: true });
    expect(await cancel(pending)).toMatchObject({ skipped: false });
    expect(await cancel(pending)).toMatchObject({ skipped: true, status: "cancelled" });
  });

  test("never cancels a different message in the conversation", async () => {
    const ctx = world("pending");
    expect(await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, { clientId: "other" })).toBe("not_found");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("rejects unrelated users and mismatched conversation ids", async () => {
    await expect(cancelPendingMessageForUser(world("pending"), "stranger" as any, "conv" as any, { messageId: "msg" })).rejects.toThrow("Unauthorized");
    await expect(cancelPendingMessageForUser(world("pending"), "owner" as any, "other" as any, { messageId: "msg" })).rejects.toThrow("conversation");
  });

  test("cancels an unstarted fenced delivery so the bubble can disappear", async () => {
    const ctx = world("pending", { delivery_protocol_version: 2, delivery_status: "pending" });
    expect(await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, { messageId: "msg" })).toBe("cancelled");
    expect(await ctx.db.get("msg")).toMatchObject({
      status: "cancelled",
      delivery_status: "cancelled-by-supersession",
    });
  });

  test("refuses a fenced delivery that has already started", async () => {
    const ctx = world("pending", { delivery_protocol_version: 2, delivery_status: "delivery-started" });
    await expect(cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, { messageId: "msg" })).rejects.toThrow("already being delivered");
    expect(ctx.db._patched).toHaveLength(0);
  });
});

describe("a refused send to a parked in-process worker", () => {
  const parked = { session_id: "agent-aec1b4dd6a907d093", agent_type: "claude_code", parent_conversation_id: "parent", is_subagent: true, pending_api_error: true, pending_api_error_kind: "rate_limit", pending_api_error_at: 1 };
  const asDaemon = (ctx: any) => ({ ...ctx, auth: { getUserIdentity: async () => ({ subject: "owner|session" }) } });

  test("releases the worker's limit park so no later revive continues it again", async () => {
    const ctx = world("pending", { content: "continue" }, parked);
    expect(await (cancelPendingMessage as any)._handler(asDaemon(ctx), { message_id: "msg" })).toMatchObject({ success: true, skipped: false });
    expect(await ctx.db.get("conv")).toMatchObject({ pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined });
  });

  test("leaves a session with its own process parked: its continue can still land later", async () => {
    const ctx = world("pending", { content: "continue" }, { ...parked, session_id: "4dc48367-d606-4f42-ad8f-59d4b834fc43", parent_conversation_id: undefined, is_subagent: undefined, runs_in_parent: false });
    await (cancelPendingMessage as any)._handler(asDaemon(ctx), { message_id: "msg" });
    expect(await ctx.db.get("conv")).toMatchObject({ pending_api_error: true, pending_api_error_kind: "rate_limit" });
  });

  test("a second cancel of the same row changes nothing", async () => {
    const ctx = world("cancelled", { content: "continue" }, parked);
    await (cancelPendingMessage as any)._handler(asDaemon(ctx), { message_id: "msg" });
    expect(await ctx.db.get("conv")).toMatchObject({ pending_api_error: true });
  });
});
