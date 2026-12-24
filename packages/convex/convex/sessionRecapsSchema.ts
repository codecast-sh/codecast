import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The "since you looked" note for one person's stretch of one session
 * (sessionRecaps.ts). One row per (person, conversation, first message after
 * the point they last looked), so reopening the session, or opening it on
 * another device from the same point, reads this row and calls no model.
 *
 * Private to `user_id`: every read and write goes through the caller's own id.
 * Only bullets tied to a real message are kept, and nothing here says what
 * waits on the person: that comes from the session's open decisions and
 * questions. Rows go after 30 days (sessionRecaps.prune) or with their
 * conversation (lib/conversationRows).
 */
export const sessionRecapTables = {
  session_recaps: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    start_message_id: v.id("messages"),
    // The view end the person's previous visit named when this was asked.
    point: v.number(),
    status: v.union(v.literal("pending"), v.literal("ready"), v.literal("failed")),
    // "summaries" when the gap was too long to read message by message.
    mode: v.optional(v.union(v.literal("messages"), v.literal("summaries"))),
    bullets: v.optional(v.array(v.object({
      group: v.union(v.literal("did"), v.literal("changed")),
      text: v.string(),
      message_id: v.string(),
      at: v.number(),
      // A message's place among those after the point; absent when a stored summary anchors the bullet.
      line: v.optional(v.number()),
    }))),
    error_code: v.optional(v.string()),
    // A clipped reason beside error_code (the model call's own words, with no key, header or request body). Written for whoever looks into a failure: forVisit never returns it.
    error_detail: v.optional(v.string()),
    // The newest message the note read: the next open asks again once enough
    // messages have come after it, so a note never sits beside a count it no
    // longer matches.
    covered_at: v.optional(v.number()),
    created_at: v.number(),
    generated_at: v.optional(v.number()),
  })
    .index("by_conversation_user_start", ["conversation_id", "user_id", "start_message_id"])
    .index("by_user_created", ["user_id", "created_at"])
    .index("by_created", ["created_at"]),
};
