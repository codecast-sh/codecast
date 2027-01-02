// What a blocked session asks of its person, and whether its alert still
// should go: the part its text (channels/textRail) and its phone push
// (pushRouter) share. A leaf, like decisionRing: no pushRouter import, so the
// push flush can re-check a staged push without closing a cycle through
// lib/blockedPush.ts.
import { decisionPushOn } from "@codecast/shared/contracts";
import { askRepeatsCard } from "@codecast/shared/contracts/askRepeatsCard";
import type { Doc, Id } from "../_generated/dataModel";
import { lineNoticesCard, queueRowWaits, ringsPhone } from "./decisionRing";

type Ctx = { db: any };

export const BLOCKED_PUSH_TYPE = "session_blocked";

/** The person a session's own pin speaks to. */
export const blockedPersonOf = (conv: Pick<Doc<"conversations">, "owner_user_id" | "user_id">): Id<"users"> => (conv.owner_user_id ?? conv.user_id) as Id<"users">;

/** A decision that still asks something of this person, or null. */
export async function decisionStillWaits(ctx: Ctx, decisionId: Id<"session_decisions">, userId: Id<"users">): Promise<any | null> {
  const d = await ctx.db.get(decisionId);
  if (!d || !ringsPhone(d)) return null;
  const queued = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", d._id)).collect();
  return queued.some((r: any) => queueRowWaits(r, userId)) ? d : null;
}

/**
 * This session's own cards that ask this person what the blocked pin asks
 * (askRepeatsCard): `waiting` in their queue, and whether one is still
 * `reading`, with the readers who may yet pass it to them.
 */
export async function cardsForAsk(ctx: Ctx, conversationId: Id<"conversations">, ask: string, userId: Id<"users">): Promise<{ waiting: any[]; reading: boolean }> {
  const cards = async (status: string) =>
    (await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).collect())
      .filter((d: any) => askRepeatsCard(ask, d));
  const waiting: any[] = [];
  for (const d of await cards("pending")) if (await decisionStillWaits(ctx, d._id, userId)) waiting.push(d);
  // The people it will ask are on the card, so one meant for somebody else holds nobody's alert.
  const mayPass = (d: any) =>
    ringsPhone({ ...d, status: "pending" }) &&
    (d.asked_user_ids ?? [d.user_id]).some((id: any) => String(id) === String(userId)) &&
    !(d.checks ?? []).some((c: any) => c.verdict !== "pass");
  return { waiting, reading: (await cards("checking")).some(mayPass) };
}

/** Whether one of this session's own cards already rings this person for the same ask, or may yet once read. */
export async function cardSpeaksFor(ctx: Ctx, conversationId: Id<"conversations">, ask: string, userId: Id<"users">): Promise<"yes" | "maybe" | "no"> {
  const { waiting, reading } = await cardsForAsk(ctx, conversationId, ask, userId);
  if (waiting.some((d) => !lineNoticesCard(d))) return "yes";
  return reading ? "maybe" : "no";
}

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
  if (conv?.thread_state_status !== "blocked" || String(blockedPersonOf(conv)) !== String(userId)) return false;
  return (await blockedRowsOf(ctx, conv._id, userId)).length > 0;
}

/**
 * The session's blocked pin is coming down (answered, withdrawn, or the
 * session moved on): the bell stops asking. An ask whose push never went is
 * forgotten whole, so it can still ring when it comes back. `conv` is the row
 * before the pin changes.
 */
export async function settleBlockedAsk(ctx: Ctx, conv: Pick<Doc<"conversations">, "_id" | "owner_user_id" | "user_id" | "thread_state_status">): Promise<void> {
  if (conv.thread_state_status !== "blocked") return;
  const userId = blockedPersonOf(conv);
  const rows = await blockedRowsOf(ctx, conv._id, userId);
  const staged = await stagedBlockedPush(ctx, userId, rows);
  if (staged) await ctx.db.delete(staged._id);
  for (const n of rows) {
    if (staged && String(n._id) === String(staged.notification_id)) await ctx.db.delete(n._id);
    else if (!n.read) await ctx.db.patch(n._id, { read: true });
  }
}

/**
 * A staged blocked push as the flush finds it. "drop": the session no longer
 * waits, or its own card rings for the same ask, which is the one a person can
 * answer. "hold": that card is still with its readers.
 */
export async function blockedPushVerdict(ctx: Ctx, row: { user_id: Id<"users">; data?: any }, user: { notification_preferences?: any }): Promise<"send" | "hold" | "drop"> {
  const conv = row.data?.conversationId ? await ctx.db.get(row.data.conversationId) : null;
  if (!conv || conv.thread_state_status !== "blocked" || conv.inbox_killed_at) return "drop";
  // Switched off since it was staged.
  if (!decisionPushOn(user.notification_preferences)) return "drop";
  const ask = (await blockedRowsOf(ctx, conv._id, row.user_id))[0]?.message;
  if (!ask) return "drop";
  const card = await cardSpeaksFor(ctx, conv._id, ask, row.user_id);
  return card === "yes" ? "drop" : card === "maybe" ? "hold" : "send";
}
