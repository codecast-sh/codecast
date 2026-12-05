// Session unread: where each viewer's attention stopped, one row per
// (user, conversation) in session_reads.
//
// The model is deliberately two numbers and one flag. `acknowledged_at` says
// when the viewer last looked at the session while it was the active view and
// they were actually at the screen; the conversation's own `updated_at` says
// when it last moved. Unread is the comparison, evaluated by every client
// (shared/contracts/sessionRead.isSessionUnread) rather than stored here — so
// an agent re-reporting the same state costs nothing (heartbeats never bump
// updated_at) while a real new turn re-lights the card, and web, mobile and
// the CLI cannot disagree about which cards are lit.
//
// `manual_unread` is the human's override: "I saw it, deal with it later".
// The next presence ack clears it, and nothing else does.
//
// Access: a read mark is never shared, so `user_id` IS the access key and the
// table carries no `workspace` (the same choice thread_reads, bookmarks and
// bucket_assignments make — see CLAUDE.md, "A table earns `workspace` only if
// a row can meaningfully be private to its owner inside a team"). Writes still
// check the conversation itself, so a mark can only be made for a session the
// caller can read.

import { mutation, query } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { getAuthenticatedUserId } from "./pendingMessages";
import { canAccessConversation } from "./lib/access";
import { resolveConversationRef } from "./conversations";
import { markWatchedActivityRead } from "./sessionWatch";

/** How many marks one client carries. Far past any inbox's visible depth; a
 *  session older than the cap has no mark and reads as unread, which is the
 *  honest answer for something the viewer has not looked at in that long. */
export const SESSION_READ_SCAN = 1000;

export type SessionReadRow = {
  _id: string;
  conversation_id: string;
  acknowledged_at: number;
  manual_unread?: boolean;
  updated_at: number;
};

function project(row: Doc<"session_reads">): SessionReadRow {
  return {
    _id: String(row._id),
    conversation_id: String(row.conversation_id),
    acknowledged_at: row.acknowledged_at,
    ...(row.manual_unread ? { manual_unread: true } : {}),
    updated_at: row.updated_at,
  };
}

async function findMark(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
): Promise<Doc<"session_reads"> | null> {
  return await ctx.db
    .query("session_reads")
    .withIndex("by_user_conversation", (q: any) =>
      q.eq("user_id", userId).eq("conversation_id", conversationId))
    .first();
}

/** The one write path. `acknowledgedAt` only ever moves forward: an ack that
 *  raced a newer one must never re-unread what the viewer already saw. */
async function upsertMark(
  ctx: MutationCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  patch: { acknowledgedAt?: number; manualUnread?: boolean },
): Promise<SessionReadRow> {
  const now = Date.now();
  const existing = await findMark(ctx, userId, conversationId);
  if (!existing) {
    const id = await ctx.db.insert("session_reads", {
      user_id: userId,
      conversation_id: conversationId,
      acknowledged_at: patch.acknowledgedAt ?? 0,
      ...(patch.manualUnread ? { manual_unread: true } : {}),
      updated_at: now,
    });
    return project((await ctx.db.get(id))!);
  }
  const next: Record<string, unknown> = { updated_at: now };
  if (patch.acknowledgedAt !== undefined && patch.acknowledgedAt > existing.acknowledged_at) {
    next.acknowledged_at = patch.acknowledgedAt;
  }
  if (patch.manualUnread !== undefined) next.manual_unread = patch.manualUnread;
  await ctx.db.patch(existing._id, next);
  return project({ ...existing, ...next } as Doc<"session_reads">);
}

/** The server's own read mark, for a moment the person needs no telling
 *  about: the hosted engine files a turn that only saved what they asked for
 *  (shared/contracts turnIsQuickSave) as read, at the turn's own stamp. */
export async function markReadBySystem(
  ctx: MutationCtx,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  at: number,
): Promise<void> {
  await upsertMark(ctx, userId, conversationId, { acknowledgedAt: at });
}

/** Resolve what the caller named (a conversation id or a short id) to a
 *  session they can read, or null when it is gone or out of their reach. */
async function findReadableConversation(
  ctx: MutationCtx,
  userId: Id<"users">,
  ref: string,
): Promise<Doc<"conversations"> | null> {
  const conversation = await resolveConversationRef(ctx, ref, userId);
  if (!conversation) return null;
  return (await canAccessConversation(ctx, userId, conversation)) ? conversation : null;
}

/** The two writes, returning null for a session the viewer cannot mark. The
 *  web dispatches its presence ack and "mark unread" for whatever session is
 *  on screen, which can be one read through a share link or a mention grant,
 *  or one deleted while its page stayed open. Such a session has no card in
 *  their inbox to light, so dispatch writes nothing and succeeds; the public
 *  mutations below turn null into an error for a CLI caller who named it. */
export async function acknowledgeIfReadable(
  ctx: MutationCtx,
  userId: Id<"users">,
  ref: string,
  acknowledgedAt?: number,
): Promise<SessionReadRow | null> {
  const conversation = await findReadableConversation(ctx, userId, ref);
  if (!conversation) return null;
  const now = Date.now();
  // Never accept a future stamp: it would swallow turns that have not landed.
  const stamp = Math.min(acknowledgedAt ?? now, now);
  await markWatchedActivityRead(ctx, userId, conversation, stamp);
  return await upsertMark(ctx, userId, conversation._id, {
    acknowledgedAt: stamp,
    manualUnread: false,
  });
}

export async function markUnreadIfReadable(
  ctx: MutationCtx,
  userId: Id<"users">,
  ref: string,
): Promise<SessionReadRow | null> {
  const conversation = await findReadableConversation(ctx, userId, ref);
  if (!conversation) return null;
  return await upsertMark(ctx, userId, conversation._id, { manualUnread: true });
}

// ── Queries ─────────────────────────────────────────────────────────────────

// The viewer's own marks. Enrichment only: a client that gets nothing back
// (an undeployed backend, a logged-out tab) falls back to its local
// "last opened" record and still renders honest cards.
export const listMine = query({
  args: {
    api_token: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<SessionReadRow[]> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) return [];
    const limit = Math.min(Math.max(args.limit ?? SESSION_READ_SCAN, 1), SESSION_READ_SCAN);
    const rows = await ctx.db
      .query("session_reads")
      .withIndex("by_user_updated", (q: any) => q.eq("user_id", userId))
      .order("desc")
      .take(limit);
    return rows.map(project);
  },
});

// ── Mutations ───────────────────────────────────────────────────────────────

// "I am looking at this session now." Called by the client only while the
// conversation is the active view AND the reader is present (usePagePresence),
// never on mere mount — a session open in a background tab is not being read.
export const acknowledge = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.string(),
    // The stamp to write. Defaults to now; the client passes the conversation's
    // own updated_at so the mark it renders optimistically is EXACTLY what the
    // server writes and the card cannot flicker back to unread on the echo.
    acknowledged_at: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<SessionReadRow> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    const mark = await acknowledgeIfReadable(ctx, userId, args.conversation_id, args.acknowledged_at);
    if (!mark) throw new Error("Conversation not found");
    return mark;
  },
});

// "Leave this one lit." Survives every later ack-free change; the next
// presence ack is what clears it.
export const markUnread = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.string(),
  },
  handler: async (ctx, args): Promise<SessionReadRow> => {
    const userId = await getAuthenticatedUserId(ctx as any, args.api_token);
    if (!userId) throw new Error("Unauthorized");
    const mark = await markUnreadIfReadable(ctx, userId, args.conversation_id);
    if (!mark) throw new Error("Conversation not found");
    return mark;
  },
});
