// What a blocked session already told its person: their one bell row, the push
// still staged for it, and the ask last texted. A leaf that only reads and
// writes rows, so sessionOwners and the message writers can take it down.
import type { Doc, Id } from "../_generated/dataModel";

type Ctx = { db: any };
type Told = Pick<Doc<"conversations">, "_id" | "blocked_told" | "texted_ask">;

export const BLOCKED_PUSH_TYPE = "session_blocked";

/** This person's bell rows for what the session is blocked on, newest first. */
export async function blockedRowsOf(ctx: Ctx, conversationId: Id<"conversations">, userId: Id<"users">): Promise<any[]> {
  const rows = (await ctx.db
    .query("notifications")
    .withIndex("by_recipient_conversation", (q: any) => q.eq("recipient_user_id", userId).eq("conversation_id", conversationId))
    .collect()).filter((n: any) => n.type === BLOCKED_PUSH_TYPE);
  return rows.sort((a: any, b: any) => b.created_at - a.created_at);
}

/** The push still staged for one of these bell rows. */
export async function stagedBlockedPush(ctx: Ctx, userId: Id<"users">, rows: any[]): Promise<any | null> {
  if (rows.length === 0) return null;
  const ids = new Set(rows.map((n) => String(n._id)));
  const outbox = await ctx.db.query("push_outbox").withIndex("by_user", (q: any) => q.eq("user_id", userId)).collect();
  return outbox.find((r: any) => r.type === BLOCKED_PUSH_TYPE && ids.has(String(r.notification_id))) ?? null;
}

/** Whether "waiting for you" would repeat the ask this session's pin already put to this person. */
export async function blockedAskRang(ctx: Ctx, conv: Doc<"conversations"> | null, userId: Id<"users">): Promise<boolean> {
  if (conv?.thread_state_status !== "blocked" || String(conv.blocked_told) !== String(userId)) return false;
  return (await blockedRowsOf(ctx, conv._id, userId)).length > 0;
}

/**
 * The session went on by itself: the bell stops asking, and the same ask later
 * is not news. One whose push never went is forgotten, so it can still ring.
 */
export async function settleBlockedAsk(ctx: Ctx, conv: Told): Promise<void> {
  const userId = conv.blocked_told;
  if (!userId) return;
  const rows = await blockedRowsOf(ctx, conv._id, userId);
  const staged = await stagedBlockedPush(ctx, userId, rows);
  if (staged) await ctx.db.delete(staged._id);
  for (const n of rows) {
    if (staged && String(n._id) === String(staged.notification_id)) await ctx.db.delete(n._id);
    else if (!n.read) await ctx.db.patch(n._id, { read: true });
  }
}

/**
 * The ask is over: its person answered, the session withdrew it, or the
 * session is somebody else's now. Nothing of it stays, whatever the pin says
 * by then, so the same words asked again ring again.
 */
export async function forgetBlockedAsk(ctx: Ctx, conv: Told): Promise<void> {
  const userId = conv.blocked_told;
  if (userId) {
    const rows = await blockedRowsOf(ctx, conv._id, userId);
    const staged = await stagedBlockedPush(ctx, userId, rows);
    if (staged) await ctx.db.delete(staged._id);
    for (const n of rows) await ctx.db.delete(n._id);
  }
  if (userId || conv.texted_ask) await ctx.db.patch(conv._id, { blocked_told: undefined, texted_ask: undefined });
}
