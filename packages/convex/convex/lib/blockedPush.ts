// A session that pins itself blocked reaches its person's phone once per ask:
// by text when they paired a phone with blocked sessions on (lib/textRail),
// by push otherwise, never both. The flush (pushRouter, blockedPushVerdict)
// drops a push whose session stopped waiting or whose own card asks the same.
import { decisionPushOn, hasThreadState } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";
import { enqueuePush } from "../pushRouter";
import { blockedPersonOf, cardSpeaksFor } from "./blockedAsk";
import { BLOCKED_PUSH_TYPE, blockedRowsOf, forgetBlockedAsk, stagedBlockedPush } from "./blockedTold";
import { clip, sessionLabel } from "./decisionRing";
import { focusHolds } from "./priorityFocus";
import { sessionNotifyLevel } from "./sessionWatch";
import { stageTextAlert } from "./textRail";

/**
 * Rings the session's person for what it is blocked on. `conv` is the row
 * before the pin was written: with no pin standing there, the ask is asked
 * anew and rings again even when its words are the same. `noticed`: another
 * notice carries it to their bell and phone, so only the text is left to send.
 */
export async function announceBlocked(ctx: { db: any; scheduler?: any }, conv: Doc<"conversations">, ask: string, noticed = false): Promise<void> {
  const userId = await blockedPersonOf(ctx, conv);
  const user: Doc<"users"> | null = userId && (await ctx.db.get(userId));
  const muted = !user || (await sessionNotifyLevel(ctx, user, conv)) === "muted";
  // What it told somebody else, or a person who has muted it since, comes down.
  if (muted || (conv.blocked_told && String(conv.blocked_told) !== String(userId))) await forgetBlockedAsk(ctx, conv);
  if (muted || !userId) return;
  // "Only my top priorities" keeps a session outside the set in the bell.
  const held = await focusHolds(ctx, user, conv);
  const texted = !held && !!(await stageTextAlert(ctx, userId, { kind: "blocked", body: ask, conversation_id: conv._id }));
  const quiet = held || texted;
  // A blocked session is a question to the person, so it rides the switch their decisions do.
  if (noticed || user.is_bot || !decisionPushOn(user.notification_preferences)) return;
  const rows = await blockedRowsOf(ctx, conv._id, userId);
  const [last] = rows;
  // The bell row is the record of what they were told: a pin reworded around the same ask is not news.
  if (last && last.message === ask && hasThreadState(conv)) {
    // Back from "working" under the same ask: the bell says it waits again, without a buzz.
    if (conv.thread_state_status !== "blocked" && last.read) await ctx.db.patch(last._id, { read: false, quiet: true });
    return;
  }
  // Its own card asked this already, and is the one they can answer.
  if ((await cardSpeaksFor(ctx, conv._id, ask, userId)) === "yes") {
    for (const n of rows) await ctx.db.delete(n._id);
    return;
  }
  await ctx.db.patch(conv._id, { blocked_told: userId });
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
