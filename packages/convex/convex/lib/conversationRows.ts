// The rows that belong to one conversation, for every path that deletes one
// (sessionDelete's purge, a regulated team's permanent delete). One list, so
// the paths cannot disagree about what a session owns.
import { internal } from "../_generated/api";
import { settleTaskWaits } from "../taskWaits";

// Every table whose rows belong to one conversation, with the index leading on
// its field: conversation_id unless a third entry names another. Docs and
// anchors are left alone: a doc is its author's own object, and an anchor is a
// role seat (seated sessions refuse deletion).
export const CONVERSATION_ROW_TABLES: ReadonlyArray<readonly [string, string] | readonly [string, string, string]> = [
  ["messages", "by_conversation_timestamp"],
  ["message_thinking", "by_conversation_message"],
  ["message_tool_inputs", "by_conversation_message"],
  ["conversation_images", "by_conversation_id"],
  ["closed_pictures", "by_conversation"],
  ["conversation_pages", "by_conversation_slug"],
  ["conversation_summaries", "by_conversation_id"],
  // What a silent state correction replaced, kept so it can be undone (idleSummary.correctSettle).
  ["settle_corrections", "by_conversation"],
  ["session_insights", "by_conversation_id"],
  ["side_answers", "by_conversation_user"],
  ["session_recaps", "by_conversation_user_start"],
  ["message_gists", "by_conversation"],
  ["session_narratives", "by_conversation"],
  ["session_narrative_records", "by_conversation"],
  ["conversation_context", "by_conversation_id"],
  ["conversation_git_diffs", "by_conversation_id"],
  ["file_changes", "by_conversation_id"],
  ["file_change_bodies", "by_conversation_change_key"],
  ["file_touches", "by_conversation"],
  ["comments", "by_conversation_id"],
  ["public_comments", "by_conversation_id"],
  ["review_comments", "by_conversation"],
  ["plan_rounds", "by_conversation"],
  ["plan_notes", "by_conversation"],
  ["composer_suggestions", "by_conversation_id"],
  ["suggestion_outcomes", "by_conversation_id"],
  ["pending_messages", "by_conversation_id"],
  ["pending_permissions", "by_conversation_status"],
  ["session_decisions", "by_conversation_status"],
  ["session_goals", "by_conversation"],
  // The versions this session sent of its plan: its words, kept in rows of their own (planVersionsSchema.ts).
  ["plan_versions", "by_conversation_called"],
  ["subagent_slots", "by_conversation"],
  ["thread_state_events", "by_conversation_at"],
  ["limited_briefs", "by_conversation"],
  ["priority_classifications", "by_conversation_at"],
  ["priority_unfiled", "by_conversation"],
  ["session_send_daily", "by_conversation_user_day"],
  ["session_owners", "by_conversation"],
  ["session_team_owners", "by_conversation"],
  ["session_viewer_triage", "by_conversation"],
  ["dialog_alerts", "by_conversation"],
  ["session_migrations", "by_conversation"],
  ["collab_grants", "by_conversation"],
  ["share_redemptions", "by_conversation_user"],
  ["conversation_read_grants", "by_conversation_user"],
  ["entity_conversations", "by_conversation"],
  ["commits", "by_conversation_id"],
  ["pull_request_sessions", "by_conversation"],
  // The tasks a session shepherds: the row names the session and means nothing without it (taskShepherd.ts).
  ["task_shepherds", "by_conversation"],
  ["call_agent_feeds", "by_conversation"],
  ["call_session_links", "by_conversation"],
  ["external_events", "by_conversation_created"],
  ["delivery_attempts", "by_conversation_sequence"],
  ["execution_bindings", "by_conversation_epoch"],
  ["conversation_execution_heads", "by_conversation"],
  ["managed_sessions", "by_conversation_id"],
  ["session_browser_tabs", "by_conversation"],
  ["reply_streams", "by_conversation"],
  // The temporary-session state row, or the stamp a commit trailer left on a session that never was one: it names the session
  // and means nothing without it, so every delete of a session takes it (a temporary session's own delete removes its row last, itself).
  ["temporary_sessions", "by_conversation"],
  // Notes it told a priority's session carry its words and a line copied from it (lib/priorityNotes).
  ["priority_notes", "by_source_conversation", "source_conversation_id"],
];

/** What deleting one of those rows does beyond the row itself. */
export async function conversationRowEffects(ctx: any, table: string, row: any): Promise<void> {
  if ((table === "conversation_images" || table === "closed_pictures") && row.storage_id) {
    await ctx.storage.delete(row.storage_id).catch(() => {});
  }
  // An open question that will never be answered fails the tasks
  // waiting on it, so their owners re-plan (task-graph.md TG2).
  if (table === "session_decisions" && row.status === "pending") {
    await settleTaskWaits(ctx, row, { status: "withdrawn" });
  }
  // A session that goes (its own delete, or its account's) leaves no shepherd trigger running for tasks it no longer holds.
  if (table === "task_shepherds") {
    await ctx.scheduler?.runAfter(0, (internal as any).taskShepherd.rowsGone, { conversation_id: row.conversation_id });
  }
}
