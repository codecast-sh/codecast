// Deploy alias (ct-111523): the priority-session spend cap is gone, but prod
// holds releaseCapHeld jobs it scheduled for wakes it held. Each now releases
// whatever the cap held on its session. Delete after the next CLI release.

import { v } from "convex/values";
import { wakeHideFields } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import { wakeHostedConversation } from "./pendingMessageWrites";
import { isConversationSafetyBlocked } from "./conversationSafety";
import { requestRemoteWake } from "./cloudWake";
import { hideViewerClosesOnWake } from "./lib/viewerTriage";
import { priorityOfOwnSession } from "./lib/prioritySessionRow";
import { prioritySpawnable } from "./prioritySessions";

/**
 * Wakes the old spend cap held on a priority's own session go to it now, every
 * held row on the conversation that is not a queued one (`message_ids` may be
 * empty: a job scheduled for one row releases them all), the way the send
 * that was held would have woken it. On a session that has ended, was killed
 * or is no longer its priority's own (a replacement runs) the rows it names
 * are dropped (cancelled), so the old session never wakes beside the new one, and so they
 * are while its priority sleeps (set aside, snoozed, done), which its restore
 * wakes afresh. Idempotent.
 */
export const releaseCapHeld = internalMutation({
  args: { conversation_id: v.id("conversations"), message_ids: v.array(v.id("pending_messages")) },
  handler: async (ctx, args): Promise<{ released: number; dropped?: number }> => {
    const conversation: any = await ctx.db.get(args.conversation_id);
    if (!conversation) return { released: 0 };
    const held = (await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", "held")).collect())
      .filter((r: any) => !r.queued);
    // The session ended, was killed or was replaced while they waited, or its priority went to sleep: nothing should
    // read them, so they are dropped. The priority's notes still hold the words, and its next wake reads those.
    // Only the rows the cap held are dropped (each scheduled its own job), never another hold on the conversation.
    const p = !conversation.ended_at && !conversation.inbox_killed_at ? await priorityOfOwnSession(ctx, conversation) : null;
    const now = Date.now();
    if (!p || !prioritySpawnable(p, now)) {
      const named = new Set(args.message_ids.map(String));
      const dropped = held.filter((r: any) => named.has(String(r._id)));
      for (const row of dropped) await ctx.db.patch(row._id, { status: "cancelled" });
      return { released: 0, dropped: dropped.length };
    }
    if (!held.length) return { released: 0 };
    for (const row of held) await ctx.db.patch(row._id, { status: "pending" });
    if (!isConversationSafetyBlocked(conversation)) await requestRemoteWake(ctx, conversation);
    await wakeHostedConversation(ctx, conversation, "routine");
    await ctx.db.patch(conversation._id, {
      updated_at: now,
      has_pending_messages: true,
      ...(conversation.status === "completed" ? { status: "active" } : {}),
      ...wakeHideFields(conversation, { machine: true }),
      ...(conversation.reported_to_parent_at ? { reported_to_parent_at: undefined } : {}),
    });
    await hideViewerClosesOnWake(ctx, conversation);
    return { released: held.length };
  },
});
