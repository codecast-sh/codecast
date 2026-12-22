// What a temporary session's delete removes besides the conversation row, as
// purge trees (lib/purgeTree.ts): the shared conversation plan minus the
// tables that are traces (a pointer at the session is never deleted, it makes
// the session permanent), plus the owner-scoped tables that point at the
// session by person and conversation (a notification, a bookmark, a read
// marker: the owner's here, everyone else's in the scrub, lib/temporaryScrub), what is keyed by a session id
// string, and the call log. The scrub of the rows that outlive the session
// (lib/temporaryTables TEMPORARY_SCRUBBED) is lib/temporaryScrub.
import { conversationRowPlan } from "./deletionPlans";
import type { PurgeNode } from "./purgeTree";
import { TEMPORARY_TRACES } from "./temporaryTables";

/** Traces that are also session content in part: the session's own delivered messages go, a message it sent out or still has queued is the trace.
 *  The runner's own owner row and own read grant are no trace (every launch writes them): by the time rows go, the last
 *  check has found no one else's, so they go with the session. */
const ALSO_PURGED = new Set(["pending_messages", "session_owners", "conversation_read_grants"]);

const idOf = (p: any) => p._id;
const userOf = (p: any) => p.user_id;

/** A person-scoped row about the session: an index of the person, then the conversation. */
const ownerRows = (table: string, index: string, field = "user_id"): PurgeNode =>
  ({ table, index, field, value: userOf, then: { field: "conversation_id", value: idOf } });

/** The tables a temporary session's delete purges, for a parent of `{ _id, user_id }`. `sessionIds` are every id the session held. */
export function temporaryPlan(sessionIds: ReadonlyArray<string>): PurgeNode[] {
  // The state row is the delete's own and goes last (lib/temporarySessions), after the pass that purges these.
  const shared = conversationRowPlan().filter((n) => n.table !== "temporary_sessions" && (!(n.table in TEMPORARY_TRACES) || ALSO_PURGED.has(n.table)));
  const bySession = (table: string, index: string): PurgeNode[] => sessionIds.map((sid) => ({ table, index, field: "session_id", value: () => sid }));
  return [
    ...shared,
    // Old rows of the retired "suggested" status: derived from the session, no inbox row. Every other card is a trace, and the delete never runs over one.
    { table: "session_decisions", index: "by_conversation_status", field: "conversation_id", value: idOf, then: { field: "status", value: () => "suggested" } },
    { table: "notifications", index: "by_recipient_conversation", field: "recipient_user_id", value: userOf, then: { field: "conversation_id", value: idOf } },
    ownerRows("bookmarks", "by_user_conversation"),
    ownerRows("inbox_hides", "by_user_conversation"),
    ownerRows("session_reads", "by_user_conversation"),
    ownerRows("bucket_assignments", "by_user_conversation"),
    ownerRows("session_views", "by_user_conversation"),
    // Notifications that name the session as their entity (the polymorphic entity_id), and every subscription to it: the
    // owner's watch setting, and a row of anyone else, found by the entity alone.
    { table: "notifications", index: "by_recipient_entity", field: "recipient_user_id", value: userOf, then: { field: "entity_id", value: (p) => String(p._id) } },
    { table: "entity_subscriptions", index: "by_entity", field: "entity_type", value: () => "conversation", then: { field: "entity_id", value: (p) => String(p._id) } },
    { table: "mcp_calls", index: "by_conversation", field: "conversation_id", value: idOf },
    ...bySession("stable_context_spool", "by_session_id"),
    ...bySession("session_metrics", "by_session_collected"),
  ];
}
