// A priority session's spend cap, applied to its wakes: once its owner's
// priority sessions spent the day's cap (lib/prioritySpend), a machine wake
// into one waits for the owner's next day (holdOnSpendCap, called by
// pendingMessages enqueuePendingMessage) and goes in then (releaseCapHeld).

import { v } from "convex/values";
import { wakeHideFields } from "@codecast/shared/contracts";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { enqueuePendingMessage } from "./pendingMessages";
import { insertEnqueuedPendingMessage, wakeHostedConversation } from "./pendingMessageWrites";
import { capHoldUntil } from "./lib/prioritySpend";
import { isConversationSafetyBlocked } from "./conversationSafety";
import { requestRemoteWake } from "./cloudWake";
import { hideViewerClosesOnWake } from "./lib/viewerTriage";
import { priorityOfOwnSession } from "./lib/prioritySessionRow";

type EnqueueArgs = Parameters<typeof enqueuePendingMessage>;

/**
 * A machine wake into a priority's own session, once its owner's priority
 * sessions spent the day's cap, waits for the owner's next day: parked as
 * "held" and released then (releaseCapHeld). A person's own words never wait,
 * and they carry what waits into the turn they start, as for a deferred note.
 * The held row's id, or null when the send goes on as usual.
 */
export async function holdOnSpendCap(ctx: EnqueueArgs[0], conversation: EnqueueArgs[1], fromUserId: Id<"users">, fields: EnqueueArgs[3]): Promise<Id<"pending_messages"> | null> {
  if (fields.human === true || fields.personAct || fields.hold || fields.defer || fields.queue || !ctx.scheduler) return null;
  const until = await capHoldUntil(ctx, conversation, Date.now());
  if (until === null) return null;
  const messageId = await insertEnqueuedPendingMessage(ctx, {
    conversationId: conversation._id,
    fromUserId,
    ownerUserId: conversation.user_id,
    fromConversationId: fields.from_conversation_id,
    content: fields.content,
    imageStorageId: fields.image_storage_id,
    imageStorageIds: fields.image_storage_ids,
    clientId: fields.client_id,
    origin: fields.origin,
    quiet: fields.quiet,
    createdAt: Date.now(),
    held: true,
  });
  await ctx.scheduler.runAfter(Math.max(0, until - Date.now()), internal.prioritySpendHold.releaseCapHeld, { conversation_id: conversation._id, message_ids: [messageId] });
  return messageId;
}

/**
 * The owner's next day came for wakes a priority session's spend cap held
 * (holdOnSpendCap): they go to the session now, with the notes
 * deferred beside them, the way the send that was held would have woken it.
 * Still over the cap (the owner's zone moved), they wait for the next day
 * again. Rows a person's message already carried in are done; on a session
 * that has ended, was killed or is no longer its priority's own (a
 * replacement runs) they are dropped (cancelled), so the old session never
 * wakes beside the new one, and so they are while its priority sleeps (set
 * aside, snoozed, done), which its restore wakes afresh; idempotent.
 */
export const releaseCapHeld = internalMutation({
  args: { conversation_id: v.id("conversations"), message_ids: v.array(v.id("pending_messages")) },
  handler: async (ctx, args): Promise<{ released: number; dropped?: number; until?: number }> => {
    const conversation: any = await ctx.db.get(args.conversation_id);
    const waiting = (await Promise.all(args.message_ids.map((id) => ctx.db.get(id)))).filter((r: any) => r?.status === "held" && !r.queued);
    // The session ended, was killed or was replaced while they waited, or its priority went to sleep: nothing should
    // read them, so they are dropped. The priority's notes still hold the words, and its next wake reads those.
    const p = conversation && !conversation.ended_at && !conversation.inbox_killed_at ? await priorityOfOwnSession(ctx, conversation) : null;
    const now = Date.now();
    if (!p || p.status !== "active" || (p.snoozed_until != null && p.snoozed_until > now)) {
      for (const row of waiting) await ctx.db.patch(row!._id, { status: "cancelled" });
      return { released: 0, dropped: waiting.length };
    }
    if (!waiting.length) return { released: 0 };
    const until = await capHoldUntil(ctx, conversation, now);
    if (until !== null) {
      await ctx.scheduler.runAfter(Math.max(0, until - now), internal.prioritySpendHold.releaseCapHeld, args);
      return { released: 0, until };
    }
    const held: any[] = await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", "held")).collect();
    let released = 0;
    for (const row of held) if (!row.queued) { await ctx.db.patch(row._id, { status: "pending" }); released++; }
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
    return { released };
  },
});
