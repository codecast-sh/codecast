/**
 * The conversation fields a share link sends: what the shared page and the
 * phone draw from the row. A field added to the table is not sent until it is
 * listed here. The summary a teammate sees starts from the same fields.
 */
export const SHARE_LINK_CONVERSATION_FIELDS = [
  "_id", "_creationTime", "user_id", "short_id", "session_id", "share_token",
  // What it is about, and where it stands.
  "title", "slug", "subtitle", "short_title", "idle_summary", "first_prompt",
  "last_message_preview", "last_message_role", "image_preview_url",
  "status", "message_count", "transcript_revision", "started_at", "updated_at",
  "thread_state", "thread_state_at", "thread_state_msg_count", "thread_state_status",
  // Who speaks in it, and as what.
  "agent_type", "model", "effort", "acting_user_id", "author_user_id", "standing_role_id",
  "icon", "icon_color", "character_avatar", "character_name", "drawn_icon",
  // The checkout: file paths are shown relative to it, and its branch line is drawn.
  "project_path", "git_root", "git_remote_url", "git_branch", "git_commit_hash", "git_ahead", "git_behind", "git_dirty",
  // Its forks and parents.
  "parent_conversation_id", "parent_message_uuid", "is_subagent", "subagent_description",
  "workflow_run_id", "is_workflow_sub", "is_workflow_primary",
  "fork_count", "forked_from", "fork_status", "fork_copied", "fork_copy_total",
  // Whether a link reader may write a suggestion.
  "guest_suggestions",
] as const;
