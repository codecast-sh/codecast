import { defineTable } from "convex/server";
import { v } from "convex/values";

// The tables of temporary sessions (lib/temporarySessions.ts) and the tombstone of a deleted session. Tables only, no
// functions: schema.ts is at its line pin, so they live here and are registered there as one group.
// Temporary sessions (lib/temporarySessions.ts). A row exists for a session a
// person started as temporary, and for nothing else: a conversation with no row
// is an ordinary one, so there is nothing to migrate.
//
// phase "active": the idle clock runs from the later of the conversation's updated_at and the mark (created_at).
// phase "expired": the session was idle past its limit. conversation.temporary_expired_at
//   hides it from the access checks (its owner's too), isRunLog and the inbox projection,
//   and its rows go at delete_at, a day later. A list that reads the conversations table
//   directly must test isExpiredTemporary itself. Keep during that day makes it ordinary again.
// phase "deleting": the delete has started (the scrub of what outlives the session, and from then on the conversation
//   row and the derived rows, are being removed, and the tombstone is written once the delete is sure to go on). Nothing
//   can keep it any more: a Keep would leave a session whose rows are half gone.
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
    phase: v.union(v.literal("active"), v.literal("expired"), v.literal("deleting"), v.literal("permanent")),
    created_at: v.number(),
    expired_at: v.optional(v.number()),
    delete_at: v.optional(v.number()),
    permanent_at: v.optional(v.number()),
    permanent_reason: v.optional(v.string()),
    notice_seen_at: v.optional(v.number()),
    // A row written for a session that was never temporary, only so that marking it later is refused (a commit trailer stamped
    // first, commits.markSessionCommitted). It tells the person nothing: temporaryState answers null for it, as for any ordinary
    // session, and the session's own delete removes it.
    never_temporary: v.optional(v.boolean()),
    // The conversation's status before expiry closed it, so Keep puts it back.
    status_before: v.optional(v.union(v.literal("active"), v.literal("completed"))),
    // The conversation's inbox_killed_at before expiry killed it (absent: it had none), so Keep puts back exactly that.
    inbox_killed_before: v.optional(v.number()),
    // Legacy: the ids the session held before a rebind, from before left_session_ids existed. Expiry carries the row's old id over when the
    // conversation moved on, and a purge freezes the ids it holds onto the row when its delete begins, so a purge that waits keeps naming them.
    // The history of a conversation's ids is left_session_ids.
    earlier_session_ids: v.optional(v.array(v.string())),
    // When the sweep first saw the session's machine back (its device beating) after the session's own row went quiet mid-turn. The
    // hold on that row ends RETURN_WAIT_MS later if the row has not beaten (lib/temporaryHold). Cleared when the row beats or the
    // machine goes quiet again, and when the session leaves the hold.
    device_back_at: v.optional(v.number()),
    // The person pressed Delete now: their request goes ahead whatever is being kept (lib/recordsKept). Cleared by everything that
    // makes the session live or ordinary again.
    delete_requested: v.optional(v.literal(true)),
    // Where the session ran, `team:<id>` or `user:<id>`, written as its conversation row goes, so a delete that is still removing the
    // rest can be asked whether that workspace's records are being kept. It decides what stays stored, never who may read it.
    ran_in: v.optional(v.string()),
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
    // The row's revision (lib/temporaryPress): raised by every applied press and every revival, carried on when a mark replaces the row.
    // Absent reads as 1. A press names the revision its window held. revived_rev is the revision the last revival wrote, which tells a
    // Delete now that a new message came in from one that another device changed.
    rev: v.optional(v.number()),
    revived_rev: v.optional(v.number()),
    revived_at: v.optional(v.number()),
    // The newest press applied, with the revision it left, and the highest seq applied per window (the newest 16 windows), so a press
    // of one window is ordered against another of its own whatever order they arrive in.
    last_press: v.optional(v.object({ w: v.string(), s: v.number(), rev: v.number() })),
    seqs: v.optional(v.array(v.object({ w: v.string(), s: v.number() }))),
    // When the person last kept it, for the order of the Keeps the feed sends (never compared with a clock).
    kept_at: v.optional(v.number()),
  })
    .index("by_conversation", ["conversation_id"])
    // The tombstone read of an expired session (lib/deletedSessions).
    .index("by_user_session", ["user_id", "session_id"])
    .index("by_user_phase_expired", ["user_id", "phase", "expired_at"])
    // The notices still waiting to be seen: a permanent row with no notice_seen_at (listTemporary). The rows that never have one
    // to show (kept, or never temporary) are written with notice_seen_at set, so they are not in this read.
    .index("by_user_phase_notice", ["user_id", "phase", "notice_seen_at"])
    // The Keeps of the person (listTemporary sends the newest, so a window holds the revision a Make temporary must name).
    .index("by_user_phase_kept", ["user_id", "phase", "kept_at"])
    // The sweep: every active row, and every expired row ordered by when it goes.
    .index("by_phase_delete_at", ["phase", "delete_at"]),

  // How long a person's temporary sessions may sit idle. Absent = one hour.
  temporary_session_settings: defineTable({
    user_id: v.id("users"),
    idle_ms: v.number(),
  }).index("by_user", ["user_id"]),

  // A session its owner deleted (sessionDelete.ts). The transcript still sits
  // on their machine, and the daemon recreates a conversation it finds missing,
  // so createConversation refuses a session_id listed here for that user.
  deleted_sessions: defineTable({
    user_id: v.id("users"),
    session_id: v.string(),
    conversation_id: v.string(),
    deleted_at: v.number(),
    // Written by a temporary session's purge (lib/temporarySessions). An ordinary delete leaves it absent: its local files
    // stay on disk, so only a temporary tombstone tells a daemon its files may go (temporaryTombstones).
    temporary: v.optional(v.boolean()),
    // What a temporary purge knew of the session, so the daemon can tell which agent's files to look for and whether a transcript
    // was written after the session expired (work the server never took). Absent on a tombstone written before they existed.
    agent_type: v.optional(v.string()),
    expired_at: v.optional(v.number()),
    // The timestamp of the newest message the server held when it purged the session, as the agent wrote it (the machine's clock, not the
    // server's). A Delete now soon after a message expires the session before its transcript is quiet, so the daemon bounds "written after the
    // server took it" by this time and not only by expired_at. Absent when the session had no message, and on tombstones written before it existed.
    last_message_at: v.optional(v.number()),
    // The id that message has in the agent's transcript. The time is one for the whole session, whichever machine or earlier session id wrote it,
    // so a daemon deletes a transcript only when it ends at this very message.
    last_message_uuid: v.optional(v.string()),
  })
    .index("by_user_session", ["user_id", "session_id"])
    // The tombstones of temporary sessions alone, paged by the daemon (sessionDelete.temporaryTombstones).
    .index("by_user_temporary", ["user_id", "temporary", "deleted_at"]),

  // A session id a conversation left (lib/accessKeys recordLeftId, written wherever a conversation takes another id), one row per person
  // (the owner and, when another, the author) and conversation. The history that the tombstone rule reads (idMayBeTombstoned): an id is
  // never tombstoned for a temporary session while another conversation of the person holds it or is recorded as having held it. A
  // temporary session's purge removes its own rows, an ordinary delete leaves them (its local files stay). The temporary session's own
  // ids come from here too, so there is no second list on its row. conversation_id is a string: the conversation may be gone.
  left_session_ids: defineTable({
    user_id: v.id("users"),
    session_id: v.string(),
    conversation_id: v.string(),
    left_at: v.number(),
  })
    .index("by_user_session", ["user_id", "session_id"])
    .index("by_conversation", ["conversation_id"]),
};
