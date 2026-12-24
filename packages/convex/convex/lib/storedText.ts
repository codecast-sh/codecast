// Which stored text of a session `vault scrub` may read and mark
// (storedRedaction.ts): its messages, and the rows that copy their text. Ids,
// names of tools and other structure are never offered, so a mark cannot
// change what a row is, only what it says.

export type TextPath = (string | number)[];
type Link = { index: string; field?: string };
type Spec = Link & { also?: readonly Link[]; report?: true; private?: string; fields: Record<string, readonly string[] | true> | true };

/**
 * Each table's text fields: `true` for every string inside, or the only keys
 * whose strings count. Rows are found by conversation_id unless `field` names
 * another, and through each link in `also`. `report`: the row is somebody's own object (a decision card, a
 * comment, a commit), so a value in it is reported and left for its owner.
 * `private`: the field naming the one person a row is for, who alone reads or
 * marks it, whoever the session belongs to.
 */
export const STORED_TEXT = {
  messages: { index: "by_conversation_timestamp", fields: { content: true, thinking: true, tool_calls: ["input"], tool_results: ["content"], files: ["name", "caption"] } },
  // A message's search copy, written with its mark: read only for a marked message (copyPage), since any other's holds what the message does.
  message_search_recent: { index: "by_message_id", field: "message_id", fields: { content: true } },
  user_sends: { index: "by_conversation_timestamp", fields: { text: true, decision: ["question"] } },
  file_changes: { index: "by_conversation_id", fields: { old_content: true, new_content: true, commit_message: true } },
  file_change_bodies: { index: "by_conversation_change_key", fields: { old_content: true, new_content: true } },
  conversation_git_diffs: { index: "by_conversation_id", fields: { git_diff: true, git_diff_staged: true, git_status: true } },
  conversation_context: { index: "by_conversation_id", fields: { stable_context: true } },
  pending_messages: { index: "by_conversation_id", fields: { content: true, typed_text: true, delivery_hold_screen: true } },
  pending_permissions: { index: "by_conversation_status", fields: { arguments_preview: true, deny_message: true, intent: true, removals: ["target", "note"], suggestions: true, rule_request: true } },
  conversation_summaries: { index: "by_conversation_id", fields: { story: true, summary: true } },
  session_insights: {
    index: "by_conversation_id",
    fields: {
      summary: true, headline: true, key_changes: true, timeline: ["event", "session_title"], turns: true, goal: true, what_changed: true,
      blockers: true, next_action: true, themes: true, corrections: true, decisions: true,
    },
  },
  session_recaps: { index: "by_conversation_user_start", private: "user_id", fields: { bullets: ["text"] } },
  session_goals: { index: "by_conversation", fields: { objective: true, reason: true, next_step: true } },
  side_answers: { index: "by_conversation_user", private: "user_id", fields: { question: true, answer: true, error_message: true, citations: true } },
  thread_state_events: { index: "by_conversation_at", fields: { text: true } },
  composer_suggestions: { index: "by_conversation_id", private: "user_id", fields: { suggestions: true } },
  suggestion_outcomes: { index: "by_conversation_id", private: "user_id", fields: { suggestion: true, shown: true } },
  priority_unfiled: { index: "by_conversation", private: "user_id", fields: { title: true, gist: true } },
  priority_notes: { index: "by_source_conversation", field: "source_conversation_id", private: "owner", fields: { text: true, source_line: true } },
  managed_sessions: { index: "by_conversation_id", fields: { open_tasks: ["description", "command"] } },
  conversation_events: { index: "by_conversation_ts", fields: { changes: true, cause: true } },
  session_migrations: { index: "by_conversation", fields: { title: true, error: true } },
  // What a person published to the public directory: its preview is the first prompt.
  public_conversations: { index: "by_conversation", fields: { title: true, description: true, tags: true, preview_text: true } },
  reply_streams: { index: "by_conversation", fields: { text: true } },
  conversations: {
    index: "by_id",
    fields: {
      title: true, subtitle: true, short_title: true, first_prompt: true, earlier_titles: true, seat_previous: ["title"], idle_summary: true,
      thread_state: true, thread_state_result: true, last_message_preview: true, activity: ["text"], stable_context: true, git_status: true,
      session_error: true, subagent_description: true, agent_name: true, last_comment_excerpt: true, draft_message: true,
      loop_state: ["prompt", "reason"], waiting_on: ["label"], browser_pane_offer: ["url", "title"], merge_back: ["reason"], pr_status: ["title"],
    },
  },
  session_decisions: { index: "by_conversation_status", report: true, fields: true },
  comments: { index: "by_conversation_id", report: true, fields: true },
  public_comments: { index: "by_conversation_id", report: true, fields: true },
  review_comments: { index: "by_conversation", report: true, fields: true },
  guest_suggestions: { index: "by_conversation_status", report: true, fields: true },
  commits: { index: "by_conversation_id", report: true, fields: true },
  external_events: { index: "by_conversation_created", report: true, fields: true },
  session_browser_tabs: { index: "by_conversation", private: "user_id", report: true, fields: true },
  authority_events: { index: "by_conversation_created", report: true, fields: true },
  ship_runs: { index: "by_conversation", private: "user_id", report: true, fields: true },
  assistant_turns: { index: "by_conversation_status", report: true, fields: true },
  // Each agent's result and last tool line, the gate's question, why a run failed.
  workflow_runs: {
    index: "by_spawner", field: "spawner_conversation_id", private: "user_id", report: true, fields: true,
    also: [{ index: "by_primary_status", field: "primary_conversation_id" }, { index: "by_subject_status", field: "subject_conversation_id" }],
  },
  // A hosted turn replays its calls with these exact arguments; no client reads them.
  message_tool_inputs: { index: "by_conversation_message", report: true, fields: true },
} as const satisfies Record<string, Spec>;

export type StoredTable = keyof typeof STORED_TEXT;
const specOf = (table: StoredTable): Spec => STORED_TEXT[table];
export const STORED_TABLES = Object.keys(STORED_TEXT) as StoredTable[];
/** The tables read page by page after the messages. */
export const COPY_TABLES = STORED_TABLES.filter((t): t is Exclude<StoredTable, "messages"> => t !== "messages");
/** A table a value is reported in and never marked. */
export const reportOnly = (table: StoredTable) => !!specOf(table).report;
/** Every way a row of `table` is tied to a session: an index and the field it starts with. */
export const linksOf = (table: StoredTable): Required<Link>[] =>
  [specOf(table), ...(specOf(table).also ?? [])].map(({ index, field }) => ({ index, field: field ?? "conversation_id" }));
/** Whether `userId`, whose session it is, may read this row of it. */
export const mayRead = (table: StoredTable, row: any, userId: string) => {
  const person = specOf(table).private;
  return !person || row[person] === userId;
};
/** The field that names the session on a row of `table`. */
export const sessionField = (table: StoredTable) => (table === "conversations" ? "_id" : table === "message_search_recent" ? "conversation_id" : (specOf(table).field ?? "conversation_id"));

/** Tables a session owns (lib/deletionPlans conversationRowPlan) that hold none of its text, and why. */
export const NO_STORED_TEXT: Record<string, string> = {
  message_thinking: "an opaque signature over a hosted turn's thinking, no readable text",
  conversation_images: "pictures: ids, sizes and links",
  conversation_pages: "slugs of the pages a session published",
  file_touches: "file paths and line numbers",
  subagent_slots: "ids and a device",
  priority_classifications: "ids, a model and an outcome",
  session_send_daily: "counts",
  session_owners: "people, and the one-line note on a handover they wrote",
  session_team_owners: "teams, and the note on a handover",
  session_viewer_triage: "flags and times",
  collab_grants: "people and what they may do",
  share_redemptions: "people and times",
  conversation_read_grants: "people and times",
  entity_conversations: "ids",
  pull_request_sessions: "ids and states",
  call_agent_feeds: "ids",
  call_session_links: "ids and times",
  delivery_attempts: "ids, states and failure codes",
  execution_bindings: "where a session runs: paths, models and states",
  conversation_execution_heads: "where a session runs next: paths, models and states",
  temporary_sessions: "the state of the session's own expiry",
  tree_snapshots: "commit ids and file paths",
  session_starts: "how a session was started: its folder and its drawn character",
  session_outside_input: "ids and times",
  plan_log_reads: "ids and times",
  session_guests: "guests' names",
  usage_pending: "token counts",
  assistant_history: "the state of an outside-input check: ids and times",
  org_role_tokens: "counts",
  org_role_hands: "counts",
  change_story_inputs: "ids",
  chat_channel_agents: "ids",
  chat_session_rooms: "ids",
  change_approvals: "a repository, commit ids and file paths",
  artifacts: "a published page is its owner's own object, replaced by publishing it again",
};

/** Every other table that names a session or a message, by why no scan of a session reads it. */
export const NOT_THE_SESSIONS: Record<string, string[]> = {
  "somebody's own words or a team record, which can repeat a session's: clean it where it is written, no scan looks there": [
    "tasks", "task_comments", "task_history", "plans", "docs", "decisions", "patterns", "agent_tasks", "priorities", "projects", "project_updates",
    "project_update_comments", "project_memory", "initiative_updates", "expectation_proposals", "org_roles", "org_proposals", "anchors",
    "pull_requests", "chat_messages", "call_chat_messages", "transcripts", "line_chats", "page_state", "bookmarks",
  ],
  "a person's own texts with codecast's phone line, kept by person like their phone's history: the copy queued into a session is in its messages": ["channel_messages"],
  "written by codecast about many sessions at once, and may repeat a line of one": ["digests", "day_timelines", "change_stories", "team_activity_events", "notifications", "event_groups"],
  "commits and deploys, with the sessions behind them": ["ship_passes", "landed_changes", "deploys"],
  "a person's own screen state, unsent drafts included": ["client_state"],
  "message ids and a note its sender wrote: it shows the messages themselves": ["message_shares"],
  "the Vault's own records: ids, names and times": ["secrets", "secret_events", "secret_approvals", "secret_access_asks", "stored_redactions"],
  "a saved approval's pattern, which the daemon matches as written": ["permission_rules"],
  "a tool call's name, size and error": ["mcp_calls", "app_calls"],
  "ids, states and times": [
    "users", "devices", "machine_resources", "checkouts", "cast_machines", "migration_batches", "move_rehearsals", "recovery_passes", "user_presence", "inbox_hides",
    "bucket_assignments", "session_reads", "session_views", "thread_reads", "view_states", "call_stage_pins", "meeting_bots", "wallet_ledger", "deleted_sessions",
  ],
};

/**
 * The fields of a searched table that can hold a string and are not searched,
 * by why: a new one fails storedRedaction.test.ts until it is in one place or
 * the other. `field.key` is a key inside a field searched in part.
 */
export const TEXT_FIELDS_LEFT: Partial<Record<StoredTable, Record<string, string[]>>> = {
  messages: {
    "ids, a model and a type": ["message_uuid", "source_device_id", "subtype", "client_id", "model", "tool_calls.id", "tool_calls.name", "tool_results.tool_use_id"],
    "end-to-end encrypted, unreadable here": ["encrypted_content"],
    "pictures": ["images"],
    "a delivered file's type, upload state and id": ["files.media_type", "files.display", "files.error", "files.tool_use_id"],
  },
  file_changes: {
    "ids, a path and a branch": ["change_key", "tool_call_id", "file_path", "commit_hash", "commit_branch"],
  },
  file_change_bodies: {
    "an id": ["change_key"],
  },
  pending_messages: {
    "ids": ["target_device_id", "client_id", "delivery_id", "resend_of_delivery_id"],
    "a delivery state's code": ["delivery_disposition_reason"],
  },
  pending_permissions: {
    "ids and names of tools": ["session_id", "tool_name", "subagent_type"],
  },
  conversation_summaries: {
    "a model": ["model"],
  },
  session_insights: {
    "commit ids and file paths": ["metadata"],
    "a time and a type": ["timeline.t", "timeline.type"],
  },
  session_recaps: {
    "a code and an id": ["error_code", "bullets.message_id"],
  },
  session_goals: {
    "an id": ["client_key"],
  },
  side_answers: {
    "an id and a code": ["client_id", "error_code"],
  },
  thread_state_events: {
    "an id": ["serves"],
  },
  composer_suggestions: {
    "an id": ["anchor_message_uuid"],
  },
  suggestion_outcomes: {
    "an id": ["anchor_message_uuid"],
  },
  priority_unfiled: {
    "an id": ["workspace"],
  },
  managed_sessions: {
    "ids": ["session_id", "tmux_session", "open_tasks.id", "open_tasks.tool_use_id"],
  },
  conversation_events: {
    "ids and a kind": ["conversation_id", "kind"],
    "code locations": ["stack"],
  },
  reply_streams: {
    "an id": ["message_id"],
  },
  session_migrations: {
    "ids": ["batch_id", "session_id", "short_id", "from_device_id", "to_device_id", "executor_device_id"],
    "a stage, paths and a check's outcome": ["stage", "source_path", "destination_path", "verification", "bring_paths"],
  },
  public_conversations: {
    "a type": ["agent_type"],
  },
  conversations: {
    "ids, keys and tokens": ["session_id", "slug", "project_hash", "share_token", "parent_message_uuid", "comment_fork_message_id", "last_comment_author_id", "short_id", "priority_step_key", "needs_input_notified_key", "watch_notified_key", "hand_wake_notified_key", "cloud_placement_token", "subagent_slot_device", "ship_target_key", "owner_device_id", "delivery_target", "restored_from_conversation_id", "waiting_on.ref", "pr_status.repository"],
    "models, accounts and settings": ["model", "effort", "cc_account", "claude_profile", "claude_profile_model", "codex_profile", "codex_profile_model", "opencode_profile", "opencode_profile_model", "cc_account_model_pin", "codex_account", "model_from_default", "cli_flags", "fork_daemon_args", "available_skills", "usage_totals"],
    "folders, branches and file paths": ["project_path", "project_via_link", "git_commit_hash", "git_branch", "git_remote_url", "git_root", "recent_files", "worktree_name", "worktree_branch", "worktree_path", "cloud_checkout_path", "cloud_seed", "local_mirror", "peer_transfer", "folder_nudge", "folder_move", "rewind_staged", "merge_back.files"],
    "states and codes": ["thread_state_status", "named_outside", "settle_verdict", "tool_blocker", "pending_api_error_kind", "hosted_stop", "cloud_context_too_large", "cloud_placement_progress", "migration", "escalated_by_role", "activity.tool", "pr_status.state"],
    "how it is drawn": ["image_preview_url", "icon", "icon_color", "character_avatar", "character_name", "drawn_icon", "last_comment_author", "agent_team_name"],
    "how a waiting session will start: a mark would change what starts, and it is cleared once it does": ["subagent_queued_start", "start_queue"],
  },
};

/** Past the longest a daemon waits for a permission's answer (seven days, SDK_PERMISSION_WAIT_MS in packages/cli/src/daemon.ts). */
const ANSWER_COLLECTED_MS = 8 * 86_400_000;
/**
 * A text that still has work to do as written: a message not settled yet (a
 * failed or undeliverable one is sent again, pendingMessages.ts), a permission
 * question the daemon matches by its arguments, a denial's reason until the
 * agent has it, and a draft its person has not sent.
 */
export const inUse = (table: StoredTable, row: any, path: TextPath): boolean =>
  (table === "pending_messages" && !["delivered", "cancelled"].includes(row.status)) ||
  (table === "pending_permissions" && (row.status === "pending" || (path[0] === "deny_message" && (row.resolved_at ?? row.created_at) > Date.now() - ANSWER_COLLECTED_MS))) ||
  (table === "conversations" && path[0] === "draft_message");

function walk(node: unknown, keys: readonly string[] | true, path: TextPath, out: { path: TextPath; text: string }[]): void {
  if (typeof node === "string") {
    const key = [...path].reverse().find((p) => typeof p === "string") as string;
    if (node && (keys === true || keys.includes(key))) out.push({ path, text: node });
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) walk(v, keys, [...path, Array.isArray(node) ? Number(k) : k], out);
  }
}

/** Every text of a row that may be marked, with where it sits. */
export function textsOf(table: StoredTable, row: any): { path: TextPath; text: string }[] {
  const out: { path: TextPath; text: string }[] = [];
  const { fields } = specOf(table);
  for (const [field, keys] of Object.entries(fields === true ? Object.fromEntries(Object.keys(row).map((f) => [f, true as const])) : fields)) walk(row[field], keys, [field], out);
  return out;
}

/** The row's changed top-level fields with each text at `path` replaced. */
export function withTexts(row: any, changes: { path: TextPath; text: string }[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const { path, text } of changes) {
    const [field, ...rest] = path as [string, ...TextPath];
    if (!rest.length) {
      patch[field] = text;
      continue;
    }
    patch[field] ??= structuredClone(row[field]);
    let at: any = patch[field];
    for (const key of rest.slice(0, -1)) at = at[key];
    at[rest[rest.length - 1]] = text;
  }
  return patch;
}

/** The marker the daemon's redaction writes (packages/cli/src/knownValueRedaction.ts markerFor). */
export const knownMarker = (name: string) => `[redacted:known:${name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64)}]`;

export type Span = { start: number; end: number; name: string };

/** `text` with each span replaced by its item's marker, or null when the spans are not in order inside it. */
export function markSpans(text: string, spans: Span[]): string | null {
  let out = "";
  let last = 0;
  for (const s of spans) {
    if (!Number.isInteger(s.start) || !Number.isInteger(s.end) || s.start < last || s.end <= s.start || s.end > text.length || !s.name) return null;
    out += text.slice(last, s.start) + knownMarker(s.name);
    last = s.end;
  }
  return out + text.slice(last);
}
