import { defineTable } from "convex/server";
import { v } from "convex/values";

// Every published page a conversation's messages link to, materialized at
// message ingest (materializeConversationPages in lib/conversationPages.ts),
// so the header gallery lists every page in the thread, not only those in the
// loaded window or those this session published itself. Only slugs of real
// pages land here.
export const conversationPageTables = {
  conversation_pages: defineTable({
    conversation_id: v.id("conversations"),
    slug: v.string(),
    message_id: v.id("messages"),
    timestamp: v.number(),
  })
    .index("by_conversation_slug", ["conversation_id", "slug"]),
};
