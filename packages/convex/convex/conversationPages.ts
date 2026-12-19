import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import { conversationPagesOf } from "./messages";
import { materializeConversationPages } from "./lib/conversationPages";
import { checkConversationAccess } from "./privacy";

/** Every published page in a conversation, the feed of the header gallery (messages.conversationPagesOf). */
export const list = query({
  args: { conversation_id: v.id("conversations"), share_token: v.optional(v.string()) },
  handler: (ctx, args) => conversationPagesOf(ctx, args),
});

const BACKFILL_PAGE_SIZE = 300;

/**
 * Sweep a conversation's whole history into conversation_pages, once: live
 * ingest indexes every new message, so this catches up history from before
 * it. Any reader may ask (the rows are derived from messages they can read);
 * the stamp makes every later call a no-op, and a sweep that dies midway
 * restarts on the next open.
 */
export const backfill = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || conversation.pages_backfilled_at !== undefined) return;
    const viewerId = await getAuthUserId(ctx);
    if (!viewerId || (await checkConversationAccess(ctx, viewerId, conversation, undefined)) === "denied") return;
    await ctx.scheduler.runAfter(0, internal.conversationPages.backfillPage, { conversation_id: args.conversation_id });
  },
});

export const backfillPage = internalMutation({
  args: { conversation_id: v.id("conversations"), cursor: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ scanned: number; done: boolean }> => {
    const page = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", args.conversation_id))
      .paginate({ cursor: args.cursor ?? null, numItems: BACKFILL_PAGE_SIZE });
    for (const msg of page.page) {
      await materializeConversationPages(ctx, args.conversation_id, msg._id, msg.timestamp, msg.content);
    }
    if (page.isDone) {
      await ctx.db.patch(args.conversation_id, { pages_backfilled_at: Date.now() });
    } else {
      await ctx.scheduler.runAfter(0, internal.conversationPages.backfillPage, {
        conversation_id: args.conversation_id,
        cursor: page.continueCursor,
      });
    }
    return { scanned: page.page.length, done: page.isDone };
  },
});
