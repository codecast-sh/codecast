import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The one-line summary a long message from another session, or a trigger's
 * prompt, reads as before it is opened (messageGists.ts). One row per message,
 * written the first time a person who may read the conversation has it on
 * screen. It says nothing the message does not, so it is readable by whoever
 * can read the conversation, and it goes with it (lib/conversationRows).
 */
export const gistMessageId = v.union(v.id("messages"), v.id("pending_messages"));

export const messageGistTables = {
  message_gists: defineTable({
    conversation_id: v.id("conversations"),
    /** A sent message, or one still queued for the session, which gets its own row in messages on delivery. */
    message_id: gistMessageId,
    gist: v.string(),
    /** GIST_VERSION it was written under. Absent on the first ones. */
    version: v.optional(v.number()),
    created_at: v.number(),
  })
    .index("by_conversation", ["conversation_id"])
    .index("by_message", ["message_id"]),
};
