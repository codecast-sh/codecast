import type { Doc, Id } from "../_generated/dataModel";
import { findEchoedPendingMessage } from "./echoMatch";
import { markPendingDelivered } from "../pendingMessages";

// The pending rows a transcript echo can adopt: every send queued for this
// conversation, matched by findEchoedPendingMessage against the redacted echo.
export async function pendingRowsForEcho(ctx: { db: any }, conversationId: Id<"conversations">): Promise<Doc<"pending_messages">[]> {
  return await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
}

// The echo's ack, once findEchoedPendingMessage paired a transcript user turn
// with the send it delivered. The echo is durable proof the agent received it,
// so the row turns "delivered" here, atomic with the message write, so the ack
// cannot be missed by a side channel and the 120s stuck reset stops
// re-injecting it (delivered is terminal). Tying the row to its message keeps
// a later identical send from re-adopting it (the delivered tier of the match
// keys off echo_message_id); a row already tied keeps its first message.
// Every adoption path (addMessage, and addMessages' insert and duplicate row)
// goes through here.
export async function settleEchoedPending(
  ctx: { db: any },
  pending: Doc<"pending_messages">,
  messageId: Id<"messages">,
): Promise<void> {
  await markPendingDelivered(ctx, pending);
  if (!pending.echo_message_id) await ctx.db.patch(pending._id, { echo_message_id: messageId });
}

// The pending rows a stamped turn names, read by id, each taken by one turn
// of the batch. A row of another conversation the same person owns is one
// the daemon delivered here on its behalf (a plan parent's message handed to
// its child): it settles, but its client id and sender stay with its own
// conversation (settleEchoesOn), so only this conversation's rows can be the
// turn's primary.
export async function stampedEchoRows(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; user_id: Id<"users"> },
  deliveryIds: readonly string[] | undefined,
  consumed: ReadonlySet<Id<"pending_messages">>,
): Promise<Doc<"pending_messages">[]> {
  const rows: Doc<"pending_messages">[] = [];
  for (const raw of deliveryIds ?? []) {
    const id = ctx.db.normalizeId("pending_messages", raw);
    if (!id || consumed.has(id) || rows.some((r) => r._id === id)) continue;
    const row = await ctx.db.get(id);
    if (!row) continue;
    if (String(row.conversation_id) === String(conversation._id)) rows.push(row);
    else if (String(row.owner_user_id ?? row.from_user_id) === String(conversation.user_id)) rows.push(row);
  }
  return rows;
}

/** Whether a stamped row belongs to the conversation its echo landed in. */
export const isOwnRow = (row: Doc<"pending_messages">, conversationId: Id<"conversations">) =>
  String(row.conversation_id) === String(conversationId);

// A legacy batch's echo, paired by its words (see MessageBatch.echo_ids).
export function legacyEchoRows(
  pendingMsgs: readonly Doc<"pending_messages">[],
  content: string | undefined,
  timestamp: number,
  consumed: ReadonlySet<Id<"pending_messages">>,
): Doc<"pending_messages">[] {
  const row = pendingMsgs.length ? findEchoedPendingMessage(pendingMsgs, content, timestamp, consumed) : undefined;
  return row ? [row] : [];
}

// Settle every delivery a turn echoes on the message that holds it. The
// message takes the sender and client id of the first delivery no other
// message took, only when it has none of its own.
export async function settleEchoesOn(
  ctx: { db: any },
  message: Doc<"messages">,
  echoed: readonly Doc<"pending_messages">[],
  primary: Doc<"pending_messages"> | undefined,
): Promise<void> {
  if (primary) {
    const patch: Record<string, unknown> = {};
    if (!message.client_id && primary.client_id) patch.client_id = primary.client_id;
    if (!message.from_user_id && primary.from_user_id) patch.from_user_id = primary.from_user_id;
    if (Object.keys(patch).length) await ctx.db.patch(message._id, patch);
  }
  for (const row of echoed) await settleEchoedPending(ctx, row, message._id);
}
