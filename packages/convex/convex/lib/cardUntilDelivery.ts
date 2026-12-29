// Find and retire a deadline wake when its card changes. A send already being delivered or folded into another turn
// cannot be taken back safely; its recipient must check the card again before acting.
import type { Doc, Id } from "../_generated/dataModel";
import { cancelRows } from "./sendRows";
import { cancelPendingMessageForUser } from "../pendingMessages";

type Card = Doc<"session_decisions">;
type Sent = NonNullable<NonNullable<Card["until"]>["sent"]>;

export const untilClientId = (card: Card) => `card-until:${card._id}:${card.until!.at}`;

export async function untilSentRow(ctx: { db: any }, card: Card, sent: Sent): Promise<{ row: Doc<"pending_messages"> | null; joint: boolean }> {
  const id = sent.id as Id<"conversations">;
  const mine = untilClientId(card);
  const own: Doc<"pending_messages"> | null =
    (await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", id).eq("client_id", mine)).first())
    ?? (await ctx.db.query("pending_messages").withIndex("by_from_moved", (q: any) => q.eq("from_conversation_id", undefined).eq("moved_from_conversation_id", id)).collect()).find((m: Doc<"pending_messages">) => m.client_id === mine)
    ?? null;
  let row = own;
  while (row?.merged_into) row = await ctx.db.get(row.merged_into);
  return { row, joint: !!own?.merged_into };
}

/** True only once no old deadline message can be delivered. A joint turn or an in-flight send stays with its recipient. */
export async function retireUntilWake(ctx: { db: any }, card: Card): Promise<boolean> {
  if (!card.until?.sent) return true;
  const { row, joint } = await untilSentRow(ctx, card, card.until.sent);
  if (!row || row.status === "cancelled") return true;
  if (joint) return false;
  const [{ outcome }] = await cancelRows([row], (r) => cancelPendingMessageForUser(ctx, card.user_id, r.conversation_id, { messageId: r._id }));
  return outcome === "cancelled";
}
