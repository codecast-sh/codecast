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

// Temporary sessions (lib/temporarySessions.ts). A row exists for a session a
// person started as temporary, and for nothing else: a conversation with no row
// is an ordinary one, so there is nothing to migrate.
//
// phase "active": the idle clock runs on the conversation's updated_at.
// phase "expired": the session was idle past its limit. It is hidden everywhere
//   (conversation.temporary_expired_at) and its rows go at delete_at, a day
//   later. Keep during that day makes it ordinary again.
// phase "permanent": it will never expire, either because the person kept it
//   (permanent_reason "kept") or because something outside the session now
//   points at it (any other reason). The row stays so the person can be told
//   why, once (notice_seen_at).
// The row of a session whose rows were deleted goes with them; the tombstone
// that keeps it from coming back is deleted_sessions.
export const temporarySessionTables = {
  temporary_sessions: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    session_id: v.string(),
    phase: v.union(v.literal("active"), v.literal("expired"), v.literal("permanent")),
    created_at: v.number(),
    expired_at: v.optional(v.number()),
    delete_at: v.optional(v.number()),
    permanent_at: v.optional(v.number()),
    permanent_reason: v.optional(v.string()),
    notice_seen_at: v.optional(v.number()),
    // The conversation's status before expiry closed it, so Keep puts it back.
    status_before: v.optional(v.union(v.literal("active"), v.literal("completed"))),
  })
    .index("by_conversation", ["conversation_id"])
    // The tombstone read of an expired session (lib/deletedSessions).
    .index("by_user_session", ["user_id", "session_id"])
    .index("by_user_phase_expired", ["user_id", "phase", "expired_at"])
    // The sweep: every active row, and every expired row ordered by when it goes.
    .index("by_phase_delete_at", ["phase", "delete_at"]),

  // How long a person's temporary sessions may sit idle. Absent = one hour.
  temporary_session_settings: defineTable({
    user_id: v.id("users"),
    idle_ms: v.number(),
  }).index("by_user", ["user_id"]),
};
