import type { Doc, Id } from "../_generated/dataModel";
import { isFencedPendingMessage } from "../executionBindings";
import { clearHasPendingIfQuiet, NON_TERMINAL_PENDING_STATUSES, patchPendingMessageStatus, senderOrOwnerCanAct } from "../pendingMessages";
import { goingIn, keepOrchestratorBrief } from "./startBrief";

// Cancelling what waits in a session's queue.

// User-initiated stop of one queued message, looked up the same way as retry
// (server id or the send's client id). Terminal: the healer never revives
// cancelled. A fenced row that has not started delivery is cancelled the same
// way a kill would; one already in the pane is left alone so we do not strand
// the delivery slot.
export async function cancelPendingMessageForUser(
  ctx: { db: any },
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  ref: { messageId?: string; clientId?: string },
): Promise<string> {
  if (!ref.messageId && !ref.clientId) throw new Error("Message identity required");
  const message = ref.messageId
    ? await ctx.db.get(ref.messageId)
    : await ctx.db.query("pending_messages")
      .withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", conversationId).eq("client_id", ref.clientId))
      .first();
  if (!message) return "not_found";
  if (message.conversation_id !== conversationId) throw new Error("Message belongs to another conversation");
  if (!(await senderOrOwnerCanAct(ctx, message, userId))) {
    throw new Error("Unauthorized: can only cancel messages you sent or own");
  }
  if (message.status === "delivered") return "delivered";
  if (message.status === "cancelled") return "cancelled";
  if (isFencedPendingMessage(message)) {
    if (
      message.delivery_status === "delivery-started" ||
      message.delivery_status === "ambiguous" ||
      message.delivery_status === "claimed"
    ) {
      throw new Error("This message is already being delivered to the session");
    }
    await ctx.db.patch(message._id, {
      delivery_status: "cancelled-by-supersession" as const,
      active_delivery_attempt_id: undefined,
      status: "cancelled" as const,
    });
    await clearHasPendingIfQuiet(ctx, message.conversation_id);
    if (message.human) await keepOrchestratorBrief(ctx, conversationId, cancelQueuedMachineMessages);
    return "cancelled";
  }
  const updated = await patchPendingMessageStatus(ctx, message, { status: "cancelled" as const });
  if (updated && message.human) await keepOrchestratorBrief(ctx, conversationId, cancelQueuedMachineMessages);
  return updated ? "cancelled" : message.status;
}

/** Cancel what waits in a session's queue that no person wrote. One already going into the pane is left to land. */
export async function cancelQueuedMachineMessages(ctx: { db: any }, conversation: { _id: Id<"conversations">; user_id: Id<"users"> }): Promise<number> {
  let cancelled = 0;
  for (const status of NON_TERMINAL_PENDING_STATUSES) {
    const rows: Doc<"pending_messages">[] = await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", status))
      .collect();
    for (const row of rows) {
      if (row.human || goingIn(row)) continue;
      if ((await cancelPendingMessageForUser(ctx, conversation.user_id, conversation._id, { messageId: row._id })) === "cancelled") cancelled++;
    }
  }
  return cancelled;
}
