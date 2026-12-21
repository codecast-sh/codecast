import { defineTable } from "convex/server";
import { v } from "convex/values";

// Every published page a conversation's messages link to, materialized at
// message ingest (materializeConversationPages in lib/conversationPages.ts),
// so the header gallery lists every page in the thread, not only those in the
// loaded window or those this session published itself. Only slugs of real
// pages land here.
const pageTables = {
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
// phase "deleting": the delete has started (the conversation row and its tombstone
//   are gone, the derived rows are being purged). Nothing can keep it any more:
//   a Keep would leave a session whose rows are half gone.
// phase "permanent": it will never expire, either because the person kept it
//   (permanent_reason "kept") or because something outside the session now
//   points at it (any other reason). The row stays so the person can be told
//   why, once (notice_seen_at).
// The row of a session whose rows were deleted goes with them; the tombstone
// that keeps it from coming back is deleted_sessions.
const temporarySessionTables = {
  temporary_sessions: defineTable({
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    session_id: v.string(),
    phase: v.union(v.literal("active"), v.literal("expired"), v.literal("deleting"), v.literal("permanent")),
    created_at: v.number(),
    expired_at: v.optional(v.number()),
    delete_at: v.optional(v.number()),
    permanent_at: v.optional(v.number()),
    permanent_reason: v.optional(v.string()),
    notice_seen_at: v.optional(v.number()),
    // The conversation's status before expiry closed it, so Keep puts it back.
    status_before: v.optional(v.union(v.literal("active"), v.literal("completed"))),
    // The conversation's inbox_killed_at before expiry killed it (absent: it had none), so Keep puts back exactly that.
    inbox_killed_before: v.optional(v.number()),
    // Session ids the conversation held before a rebind (a web or phone start carries a stub id until the daemon
    // links the real one). The tombstone covers every id the session ever had.
    earlier_session_ids: v.optional(v.array(v.string())),
    // While a purge chain runs on this row, the sweep leaves it alone until this time.
    purge_lease_until: v.optional(v.number()),
    // Where a pass that ran out of budget stopped, so the next one goes on from there and the job always ends:
    // the last check for anything that points at the session (trace_scan), and the scrub of the rows that outlive
    // it (scrub_scan). `step` names the table being read, `after` is the _creationTime it got to, as a string.
    trace_scan: v.optional(v.object({ step: v.string(), after: v.union(v.string(), v.null()) })),
    scrub_scan: v.optional(v.object({ step: v.string(), after: v.union(v.string(), v.null()) })),
    // A trace written while the delete was running (phase "deleting"): the first reason. The delete stops at its next pass,
    // before it removes the conversation, and the session is permanent (lib/temporarySessions rescueDeleting).
    rescue_reason: v.optional(v.string()),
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

/** Every table of this file, registered in schema.ts as one group. */
export const conversationPageTables = { ...pageTables, ...temporarySessionTables };
