// A session that pins itself blocked reaches its person's phone once per ask:
// by text when they paired a phone with blocked sessions on (lib/textRail),
// by push otherwise, never both. The flush (pushRouter, blockedPushVerdict)
// drops a push whose session stopped waiting or whose own card asks the same.
import { decisionPushOn } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { enqueuePush } from "../pushRouter";
import { BLOCKED_PUSH_TYPE, blockedRowsOf, cardSpeaksFor, stagedBlockedPush } from "./blockedAsk";
import { clip, sessionLabel } from "./decisionRing";

/**
 * Rings `user` for what `conv` is blocked on. `conv` is the row before the pin
 * was written: with no pin standing there, the ask is asked anew and rings
 * again even when its words are the same. `quiet` leaves it in the bell alone.
 */
export async function announceBlocked(
  ctx: { db: any; scheduler?: any },
  user: Doc<"users">,
  conv: Doc<"conversations">,
  ask: string,
  quiet: boolean,
): Promise<void> {
  // A blocked session is a question to the person, so it rides the switch their decisions do.
  if (user.is_bot || !decisionPushOn(user.notification_preferences)) return;
  const userId = user._id as Id<"users">;
  const rows = await blockedRowsOf(ctx, conv._id, userId);
  const [last] = rows;
  // The bell row is the record of what they were told: a pin reworded around the same ask is not news.
  if (last && last.message === ask && conv.thread_state) {
    // Back from "working" under the same ask: the bell says it waits again, without a buzz.
    if (conv.thread_state_status !== "blocked" && last.read) await ctx.db.patch(last._id, { read: false, quiet: true });
    return;
  }
  // Its own card asked this already, and is the one they can answer.
  if ((await cardSpeaksFor(ctx, conv._id, ask, userId)) === "yes") {
    for (const n of rows) await ctx.db.delete(n._id);
    return;
  }
  const title = sessionLabel(conv);
  const body = clip(ask, 200);
  // A push still waiting to go says the latest ask.
  const staged = quiet ? null : await stagedBlockedPush(ctx, userId, rows);
  if (staged) {
    await ctx.db.patch(staged.notification_id, { message: ask, read: false });
    await ctx.db.patch(staged._id, { title, body });
    return;
  }
  // One row per session, replaced rather than patched: the desktop banner fires for a row it has not seen.
  for (const n of rows) await ctx.db.delete(n._id);
  const conversationId = String(conv._id);
  const notificationId = await ctx.db.insert("notifications", {
    recipient_user_id: userId,
    type: BLOCKED_PUSH_TYPE,
    entity_type: "conversation",
    entity_id: conversationId,
    conversation_id: conv._id,
    message: ask,
    read: false,
    created_at: Date.now(),
    ...(quiet ? { quiet: true } : {}),
  });
  if (quiet) return;
  await enqueuePush(ctx, {
    user,
    notification_id: notificationId,
    type: BLOCKED_PUSH_TYPE,
    title,
    body,
    data: { type: BLOCKED_PUSH_TYPE, conversationId, entity_type: "conversation", entity_id: conversationId },
  });
}
