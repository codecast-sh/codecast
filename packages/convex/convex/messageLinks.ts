// A person's own links to single messages (message_shares): what a session
// has, and turning them off. No answer here carries a link's code.
import { v } from "convex/values";
import { query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { getAuthenticatedUserId } from "./pendingMessages";
import { messageLinkOpens, recordMessageLink } from "./lib/shareToken";

const PREVIEW = 80;
const COUNT_PAGE = 25;

/** The links `userId` made on one session that still open, newest first. */
async function myOpenLinks(ctx: Pick<QueryCtx, "db">, userId: Id<"users">, conversation: Doc<"conversations">) {
  const mine = (id: Id<"conversations"> | undefined) =>
    ctx.db.query("message_shares").withIndex("by_user_conversation", (q) => q.eq("user_id", userId).eq("conversation_id", id)).collect();
  const out: { share: Doc<"message_shares">; message: Doc<"messages"> }[] = [];
  // A link made before links named their session is placed by its message.
  for (const share of [...(await mine(conversation._id)), ...(await mine(undefined))]) {
    if (share.revoked_at) continue;
    const message = await ctx.db.get(share.message_id);
    if (message?.conversation_id !== conversation._id) continue;
    if (await messageLinkOpens(ctx, share, conversation)) out.push({ share, message });
  }
  return out.sort((a, b) => b.share.created_at - a.share.created_at);
}

/** The caller's own open links on one session. */
export const forConversation = query({
  args: { conversation_id: v.id("conversations"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    const conversation = userId && (await ctx.db.get(args.conversation_id));
    if (!userId || !conversation) return [];
    return (await myOpenLinks(ctx, userId, conversation)).map(({ share, message }) => ({
      _id: share._id,
      conversation_id: conversation._id,
      message_id: share.message_id,
      messages: share.message_ids?.length || 1 + (share.context_before ?? 0) + (share.context_after ?? 0),
      preview: (message.content ?? "").replace(/\s+/g, " ").trim().slice(0, PREVIEW),
      created_at: share.created_at,
    }));
  },
});

/** How many open links the caller has on each of their sessions, a page of links at a time: a session may be on two pages. */
export const counts = query({
  args: { cursor: v.optional(v.string()), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Unauthorized: must be logged in");
    const page = await ctx.db.query("message_shares").withIndex("by_user_conversation", (q) => q.eq("user_id", userId))
      .paginate({ cursor: args.cursor ?? null, numItems: COUNT_PAGE });
    const open = new Map<Id<"conversations">, number>();
    const sessions = new Map<Id<"conversations">, Doc<"conversations"> | null>();
    for (const share of page.page) {
      const message = share.revoked_at ? null : await ctx.db.get(share.message_id);
      if (!message) continue;
      const id = message.conversation_id;
      if (!sessions.has(id)) sessions.set(id, await ctx.db.get(id));
      const conversation = sessions.get(id);
      if (conversation && (await messageLinkOpens(ctx, share, conversation))) open.set(id, (open.get(id) ?? 0) + 1);
    }
    return { sessions: [...open].map(([conversation_id, count]) => ({ conversation_id, count })), cursor: page.isDone ? null : page.continueCursor };
  },
});

/** Turn off the caller's own links on a session: those named, or all of them. The rows stay, as the record of what was open and until when. */
export async function turnOffMessageLinksFor(ctx: Pick<MutationCtx, "db">, userId: Id<"users">, conversationId: string, linkIds?: string[] | null): Promise<number> {
  const id = ctx.db.normalizeId("conversations", conversationId);
  const conversation = id && (await ctx.db.get(id));
  if (!conversation) throw new Error("Conversation not found");
  const named = linkIds ? new Set(linkIds) : null;
  let off = 0;
  for (const { share } of await myOpenLinks(ctx, userId, conversation)) {
    if (named && !named.has(share._id)) continue;
    await ctx.db.patch(share._id, { revoked_at: Date.now(), revoked_by: userId });
    await recordMessageLink(ctx, "share_link_revoked", userId, conversation, share);
    off++;
  }
  return off;
}
