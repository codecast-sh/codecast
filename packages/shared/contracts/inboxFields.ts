// ── Field ownership (design C1) ─────────────────────────────────────────────

// The overlay-owned FACT fields: one writer (sessionsLiveness / its team twin).
// The server strip list (every other sessions channel nulls these) and the
// client preserve list both derive from this constant, with a signature test,
// so no channel can write a torn or stale fact over a fresher one.
export const INBOX_FACT_FIELDS = [
  "agent_status",
  "is_idle",
  "is_unresponsive",
  "awaiting_input",
  "is_connected",
  "tmux_session",
  // "sdk" while the session runs in an Agent SDK host (no pane to attach).
  "claude_backend",
  "permission_mode",
  "agent_started_at",
  "open_tasks",
  "open_tasks_at",
  "message_count",
  "updated_at",
  "last_turn_allows_park",
  // The is_idle inputs (ct-47609): everything deriveLiveAt needs to re-run the
  // server's idle, responsiveness and status trust rules at ANY instant, so
  // the +45s settle, the heartbeat lapse and the trust decay flip on the
  // replica's own clock instead of waiting for a server re-execution.
  "agent_status_updated_at",
  // The settle's own facts (ct-49533): whether it came from a lifecycle event
  // rather than a turn ending — which the replica must place exactly as the
  // server does — and which turn it belongs to, the identity a completion
  // consumer dedupes on when the status itself stops moving.
  "agent_status_boundary",
  "turn_completed_at",
  "hibernated_at",
  "last_heartbeat",
  "last_role_is_user",
  "auq_open",
  "daemon_alive_until",
  "producing_until",
  // A child of this row is asking (the asking rollup's child half), stamped
  // on member rows: the child may sit outside the replica's window (ct-56051).
  "child_asking",
  // When that child's ask stops counting (its heartbeat ages out of the live
  // pool, its status outlives its trust): the lift decays with time alone, so the
  // replica reads it at its own clock (childAskingAt). Null: no time bound.
  "child_asking_until",
  // A nested child of this row is live (a non-idle trusted status): what puts
  // a standing session in front of the person when its only work is a
  // subagent, which is never a member the ride can see.
  "child_live",
  // What the agent is doing right now (conversations.activity): stamped at
  // message ingest from the newest tool call, cleared when the turn settles.
  // Overlay borne so a tool call never changes the session list result; the
  // overlay already re-pushes on the same flush (updated_at is a fact).
  "activity",
  // What waking the session costs (wakeCost.ts): both move on every model
  // call, so on the base list they re-pushed the whole multi-MB session list
  // to every open tab about once a second (2026-10-01).
  "context_tokens",
  "last_model_call_at",
] as const;

// The inbox row's BODY fields: every key a base sessions channel writes
// besides the facts (enrichInboxSessionRow, stampInboxViewerFields and
// buildSubagentChildRow in conversations.ts). A row is an allowlist, not the
// raw conversation: sync-log cargo lands a raw field only when (after its
// rename) it is one of these, or the next list or byIds push would remove it
// again. A convex test pins this set to what those three functions write.
export const INBOX_ROW_FIELDS = [
  "_id", "session_id", "user_id", "team_id", "status", "tool_call_open_at", "is_private", "team_visibility", "team_answered_by", "team_answered_at",
  "title", "subtitle", "started_at", "history_import", "agent_type", "model", "effort", "transcript_revision",
  "project_path", "git_root", "git_branch", "git_remote_url", "worktree_name", "worktree_branch",
  // A staged "Rewind to here" in the checkout (treeSnapshots.reportRewindStaged): the
  // conversation header reads it live from the row, for a fork's parent too.
  "rewind_staged",
  // The priority the pass mapped this session to: the inbox's Priorities order. priority_step_key is
  // always null, a pl-1199 deploy alias for phone builds from before milestones went.
  "priority_id", "priority_step_key",
  "parent_conversation_id", "parent_message_uuid", "spawned_by_conversation_id", "forked_from", "project_id", "project_via_link",
  "is_subagent", "is_workflow_sub", "is_workflow_primary", "agent_team_name", "agent_name",
  "handed_off_from_conversation_id", "handed_off_from_details", "handed_off_to_conversation_id", "handed_off_to_details",
  "implementation_session",
  "inbox_pinned_at", "is_pinned", "inbox_dismissed_at", "inbox_stashed_at", "inbox_stash_hidden", "fire_and_forget", "inbox_dimmed_at",
  "inbox_snoozed_until", "inbox_killed_at", "temporary_expired_at", "inbox_closed_at", "inbox_adopted_at", "inbox_stash_ride", "headless_launch", "runs_in_parent", "is_deferred", "inbox_deferred_at", "inbox_rest", "inbox_rest_at", "user_rest",
  "settle_verdict", "settle_verdict_at", "settle_ask", "is_favorite", "clean_chat",
  "has_pending", "pending_since", "person_waiting_since", "send_held", "pending_hold_reason", "last_user_message", "pending_api_error", "pending_api_error_at", "pending_api_error_kind", "recovery_until", "session_error", "hosted_stop", "tool_blocker",
  // Started on the promise that nothing reaches it after its brief: the recovery card leaves it out.
  "one_brief",
  // Runs without memory (docs/architecture/no-memory.md): on the row only when set, so the phone's list can mark it.
  "no_memory",
  "idle_summary", "thread_state", "thread_state_at", "thread_state_msg_count", "thread_state_status",
  "open_comment_threads", "last_comment_at", "last_comment_author", "last_comment_author_id", "last_comment_excerpt",
  "active_plan", "active_task", "agent_task_id", "armed_trigger_kind", "parked_wake_kind", "waiting_on", "last_turn_at", "pin_predates_user_message", "owner_told", "loop_state", "pr_status",
  "workflow_run_id", "workflow_run_name", "workflow_run_status", "workflow_run_kind", "workflow_run_started_at",
  "workflow_run_activity", "workflow_run_agents_done", "workflow_run_agents_total",
  // An adopted flow station's flow (enrichInboxSessionRow).
  "flow_name", "flow_run_id",
  "anchor_id", "is_anchor", "last_turn_origin", "org_role_id", "standing_role_id", "role", "acting_user_id",
  "character_avatar", "character_name", "drawn_icon", "icon", "icon_color", "image_preview_url", "browser_pane_offer",
  "owner_device_id", "owner_user_id",
  // The owners model (team feature session_owners), stamped only on a row it
  // applies to (underOwnersModel): the marker, the implicit starter (the one
  // owner a row can name without reading owner rows), the session that owns
  // it, whether a role started it, the last owner write (an ENRICH trigger),
  // the turn a finished subagent took since (finishedChild),
  // when a person dragged it under a parent (its placement in the inbox),
  // and its current wait's escalation: when, the message count it covers, and
  // the person it reached that no owner row names (waitReachedPeople). Who
  // else owns it is the owners read, never the row.
  "owners_model", "implicit_owner", "owner_session_id", "role_started", "owners_changed_at", "pin_reopened_at", "adopted_at", "wait_up_at", "wait_up_count", "wait_up_person",
  // When a person took it over from its parent, on or off the model: from
  // then on it is theirs to hear (shared answersToParent), and under the
  // model it takes the nested seat.
  "parent_released_at",
  // The waiting episode the needs-input push last covered ("<count>:<kind>"):
  // an escalated wait's kind (shared escalatedAsks).
  "needs_input_notified_key",
  // The terminal's own dialog it shows (shared openDialogOf).
  "dialog_count", "dialog_key", "dialog_machine", "dialog_at",
  "author_avatar", "local_mirror", "migration_batch_id",
  "cloud_placement", "cloud_seed", "cloud_workspace", "cloud_context_too_large", "cloud_placement_progress",
  "subagent_slot", "subagent_slot_at", "subagent_slot_device", "subagent_caps", "merge_back",
  // Set while the session waits in the work queue (workQueue.ts), whoever views it.
  "start_queue_key",
  // The viewer stamps (stampInboxViewerFields).
  "owned_by_me", "team_session", "author_name", "author_email", "assigned_ping", "owner_name", "owner_email",
] as const;

// The Claude and Codex account a session runs on. A profile is often named for the
// login's address, so a row carries them for the session's own person, and for anyone
// else who may read the session only while that person hides no email, as that reader may
// read them (readsSessionAccount, stampInboxViewerFields).
export const INBOX_ACCOUNT_ROW_FIELDS = ["cc_account", "codex_account"] as const;

// The fields whose presence on a row depends on who reads it (stampInboxViewerFields):
// the accounts above, and the provider profiles with their models, which are the owner's
// machine-local setup and on the owner's row alone. They are not INBOX_ROW_FIELDS on
// purpose: sync-log cargo fans a raw column change out to everyone who can see the
// session. The server strips from each reader's cargo what they may not read
// (syncLog.projectAction), and the client never lands one: a change refetches the
// viewer-aware row instead (planSessions).
export const INBOX_OWNER_ROW_FIELDS = ["claude_profile", "claude_profile_model", "codex_profile", "codex_profile_model", "opencode_profile", "opencode_profile_model", ...INBOX_ACCOUNT_ROW_FIELDS] as const;

// The row fields only a row under the owners model carries (underOwnersModel),
// so an un-flagged row has exactly the shape it had before the model: the
// list omits them off the model, and cargo never lands them there. A missing
// field reads as null everywhere (underOwnersModel is `=== true`).
export const INBOX_MODEL_ONLY_ROW_FIELDS: ReadonlySet<string> = new Set([
  "owners_model", "implicit_owner", "owner_session_id", "role_started", "owners_changed_at", "pin_reopened_at",
  "adopted_at", "wait_up_at", "wait_up_count", "wait_up_person", "needs_input_notified_key",
]);

const INBOX_ROW_FIELD_SET: ReadonlySet<string> = new Set(INBOX_ROW_FIELDS);
/** Whether a key belongs on an inbox row's body (INBOX_ROW_FIELDS): what a
 *  client write may land on a cached sessions row. */
export const isInboxRowField = (key: string): boolean => INBOX_ROW_FIELD_SET.has(key);

// The projection STAMP fields — checking data, never render sources on a
// replica: stripped from every row channel, stored only in the client's
// per-scope sessionsProjection buffer, and never merged onto session rows.
// `bucket_stale_at` is a client recompute scheduling hint and payload
// staleness signal; `stale_bucket` is never rendered.
export const INBOX_PROJECTION_FIELDS = [
  "bucket",
  "work_state",
  "asking",
  "below_fold",
  "bucket_stale_at",
  "stale_bucket",
] as const;
