// The links to single messages of a session (message_shares): what its owners
// see, and turning them off. No answer here carries a link's code.
import { v } from "convex/values";
import { query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { getAuthenticatedUserId } from "./pendingMessages";
import { isConversationOwner } from "./privacy";
import { listSessionPartyIds } from "./sessionOwners";
import { personNamer } from "./lib/personNaming";
import { messageLinkOpens, recordMessageLink } from "./lib/shareToken";

const PREVIEW = 80;

/** Every link on a session that still opens, whichever owner made it, newest first. */
export async function openLinks(ctx: Pick<QueryCtx, "db">, conversation: Doc<"conversations">) {
  const shares = await ctx.db.query("message_shares").withIndex("by_conversation", (q) => q.eq("conversation_id", conversation._id)).collect();
  // A link made before links named their session is found through its maker
  // and placed by its message. Only an owner's link opens, so only owners are read.
  const owners = new Set([conversation.user_id, ...(conversation.owner_user_id ? [conversation.owner_user_id] : []), ...(await listSessionPartyIds(ctx, conversation._id))]);
  for (const owner of owners) {
    shares.push(...(await ctx.db.query("message_shares").withIndex("by_user_conversation", (q) => q.eq("user_id", owner).eq("conversation_id", undefined)).collect()));
  }
  const out: { share: Doc<"message_shares">; message: Doc<"messages"> }[] = [];
  for (const share of shares) {
    if (share.revoked_at) continue;
    const message = await ctx.db.get(share.message_id);
    if (message?.conversation_id !== conversation._id) continue;
    if (await messageLinkOpens(ctx, share, conversation)) out.push({ share, message });
  }
  return out.sort((a, b) => b.share.created_at - a.share.created_at);
}

/** A session's open links, for its owners. `by` names the maker when it is another owner. */
export const forConversation = query({
  args: { conversation_id: v.id("conversations"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    const conversation = userId && (await ctx.db.get(args.conversation_id));
    if (!userId || !conversation || !(await isConversationOwner(ctx, userId, conversation))) return [];
    const namer = personNamer(ctx, userId);
    return await Promise.all((await openLinks(ctx, conversation)).map(async ({ share, message }) => ({
      _id: share._id,
      conversation_id: conversation._id,
      message_id: share.message_id,
      messages: share.message_ids?.length || 1 + (share.context_before ?? 0) + (share.context_after ?? 0),
      preview: (message.content ?? "").replace(/\s+/g, " ").trim().slice(0, PREVIEW),
      ...(share.user_id === userId ? {} : { by: await namer.name(await ctx.db.get(share.user_id)) }),
      created_at: share.created_at,
    })));
  },
});

/** An owner turns off links on their session: those named, or all of them. The rows stay, as the record of what was open and until when. */
export async function turnOffMessageLinksFor(ctx: Pick<MutationCtx, "db">, userId: Id<"users">, conversationId: string, linkIds?: string[] | null): Promise<number> {
  const id = ctx.db.normalizeId("conversations", conversationId);
  const conversation = id && (await ctx.db.get(id));
  if (!conversation || !(await isConversationOwner(ctx, userId, conversation))) throw new Error("Conversation not found");
  const named = linkIds ? new Set(linkIds) : null;
  let off = 0;
  for (const { share } of await openLinks(ctx, conversation)) {
    if (named && !named.has(share._id)) continue;
    await ctx.db.patch(share._id, { revoked_at: Date.now(), revoked_by: userId });
    await recordMessageLink(ctx, "share_link_revoked", userId, conversation, share);
    off++;
  }
  return off;
}
