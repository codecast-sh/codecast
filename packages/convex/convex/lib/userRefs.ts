// Which rows belong to a person. Read by the account merge (admin_mergeUser.ts),
// which moves them, and by accountHolds, which asks whether there are any.
import { GITHUB_SIGN_IN_SCOPES } from "@codecast/shared/contracts/githubScopes";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export type UserRef = { table: string; field: string; index: string | null };

// (table, field, indexName | null) — when indexName is present, use the
// indexed query; otherwise fall back to a small filter scan. All app tables
// that reference v.id("users") in the schema are covered, plus the two auth
// tables that carry a userId.
export const USER_REFS: ReadonlyArray<UserRef> = [
  // App tables with by_user_id (or equivalent leading-on-user) index.
  { table: "daemon_commands", field: "user_id", index: "by_user_pending" },
  { table: "team_memberships", field: "user_id", index: "by_user_id" },
  // Vault access (vaultAccessSchema.ts): group membership, asks for access, outside input on sessions.
  // A grant to the old account inside a secret's access list is not rewritten: an admin re-grants it.
  { table: "team_group_members", field: "user_id", index: null },
  { table: "secret_access_asks", field: "user_id", index: "by_user" },
  { table: "session_outside_input", field: "user_id", index: null },
  { table: "directory_team_mappings", field: "user_id", index: "by_user_id" },
  { table: "conversations", field: "user_id", index: "by_user_id" },
  { table: "bookmarks", field: "user_id", index: "by_user_id" },
  { table: "decisions", field: "user_id", index: "by_user_id" },
  { table: "patterns", field: "user_id", index: "by_user_id" },
  { table: "file_touches", field: "user_id", index: "by_user_file" },
  { table: "comments", field: "user_id", index: "by_user_id" },
  { table: "sync_cursors", field: "user_id", index: "by_user_id" },
  { table: "rate_limits", field: "user_id", index: "by_user_endpoint" },
  { table: "api_tokens", field: "user_id", index: "by_user_id" },
  { table: "managed_sessions", field: "user_id", index: "by_user_id" },
  { table: "session_metrics", field: "user_id", index: "by_user_collected" },
  { table: "reviews", field: "reviewer_user_id", index: "by_reviewer" },
  { table: "team_activity_events", field: "actor_user_id", index: "by_actor" },
  { table: "session_insights", field: "actor_user_id", index: "by_actor_generated_at" },
  { table: "day_timelines", field: "user_id", index: "by_user_date" },
  // Team Changes editions have no user_id; the index equality never reaches
  // them, so a merge leaves a team's editions alone.
  { table: "digests", field: "user_id", index: "by_user_scope_date" },
  { table: "notifications", field: "recipient_user_id", index: "by_recipient" },
  { table: "agent_tasks", field: "user_id", index: "by_user_run_at" },
  // A task's shepherd (taskShepherdSchema.ts): the person who turned it on, whose session hears the task.
  { table: "task_shepherds", field: "user_id", index: "by_user_id" },
  { table: "projects", field: "user_id", index: "by_user_id" },
  { table: "plans", field: "user_id", index: "by_user_id" },
  { table: "tasks", field: "user_id", index: "by_user_id" },
  { table: "orchestration_events", field: "user_id", index: "by_user_id" },
  { table: "progress_events", field: "user_id", index: "by_user_id" },
  { table: "docs", field: "user_id", index: "by_user_id" },
  { table: "plan_versions", field: "user_id", index: "by_user" },
  { table: "plan_notes", field: "author_id", index: "by_author_client" },
  { table: "doc_presence", field: "user_id", index: "by_user_doc" },
  { table: "workflows", field: "user_id", index: "by_user_id" },
  { table: "workflow_runs", field: "user_id", index: "by_user_id" },
  { table: "client_state", field: "user_id", index: "by_user_id" },
  { table: "daemon_logs", field: "user_id", index: "by_user_timestamp" },
  { table: "plan_templates", field: "user_id", index: "by_user_id" },
  { table: "entity_subscriptions", field: "user_id", index: "by_user" },
  // v2 local-first substrate. Comment view revisions live in the conversation
  // OWNER's domain, so remapping conversations.user_id without migrating these
  // heads resets every merged conversation's revision to 0 for viewers —
  // clients then reject the "moved backwards" coverage and their durable
  // comment views freeze (matrix SRV-05). Receipts must follow the principal
  // or replayed command ids re-execute as duplicates after a merge.
  { table: "local_view_heads", field: "principal_id", index: "by_principal_contract_view" },
  { table: "local_command_receipts", field: "principal_id", index: "by_principal_command" },
  { table: "authSessions", field: "userId", index: "userId" },
  { table: "authAccounts", field: "userId", index: "userIdAndProvider" },
  { table: "pending_messages", field: "from_user_id", index: "by_user_status" },
  // App tables without an index on the user field — small filter scans.
  // Caller may need to re-run if `more` returns true.
  { table: "public_conversations", field: "user_id", index: null },
  { table: "public_comments", field: "user_id", index: null },
  { table: "review_comments", field: "author_user_id", index: "by_author_git_root" },
  { table: "pending_permissions", field: "resolved_by", index: null },
  { table: "github_app_installations", field: "installed_by_user_id", index: null },
  { table: "message_shares", field: "user_id", index: "by_user_conversation" },
  { table: "system_config", field: "updated_by", index: null },
  { table: "plans", field: "owner_id", index: null },
  { table: "projects", field: "owner_id", index: null },
  { table: "entity_conversations", field: "user_id", index: null },
];

// Held by a person too, but not moved by the merge.
const ALSO_HELD: ReadonlyArray<UserRef> = [
  { table: "devices", field: "user_id", index: "by_user_id" },
  { table: "priorities", field: "user_id", index: "by_user_workspace_status" },
  { table: "priority_notes", field: "owner", index: "by_owner_created" },
  { table: "priority_progress", field: "owner", index: "by_owner_created" },
  { table: "priority_corrections", field: "user_id", index: "by_user_client_key" },
  { table: "artifacts", field: "user_id", index: "by_user" },
  { table: "artifact_identities", field: "user_id", index: "by_user_artifact" },
  { table: "image_uploads", field: "user_id", index: "by_user" },
  { table: "closed_pictures", field: "user_id", index: "by_user" },
  { table: "session_owners", field: "user_id", index: "by_user" },
  { table: "team_join_requests", field: "user_id", index: "by_user_team" },
  { table: "passkeys", field: "user_id", index: "by_user" },
  { table: "phone_links", field: "user_id", index: "by_user" },
  { table: "channel_messages", field: "user_id", index: "by_user_created" },
  { table: "wallets", field: "user_id", index: "by_user" },
  { table: "google_installations", field: "scope_user_id", index: "by_scope_user" },
  { table: "slack_installations", field: "scope_user_id", index: "by_scope_user" },
  { table: "slack_users", field: "codecast_user_id", index: "by_codecast_user" },
  { table: "github_app_installations", field: "scope_user_id", index: "by_scope_user" },
  { table: "mcp_grants", field: "user_id", index: "by_user" },
  { table: "capability_bindings", field: "user_id", index: "by_user_scope" },
  { table: "capability_consents", field: "user_id", index: "by_user_device_slug" },
  { table: "capability_content", field: "user_id", index: "by_user_kind_name" },
  { table: "team_kit_applied", field: "user_id", index: "by_user_device_slug" },
  { table: "account_shares", field: "user_id", index: "by_user_email" },
  { table: "account_pool_copies", field: "user_id", index: "by_user_device" },
  { table: "device_shares", field: "user_id", index: "by_user_device" },
  { table: "peer_links", field: "user_id", index: "by_user" },
  { table: "cast_machines", field: "user_id", index: "by_user" },
  { table: "cast_env_machines", field: "user_id", index: "by_user" },
  { table: "data_folders", field: "user_id", index: "by_user_path" },
  { table: "data_files", field: "user_id", index: "by_user_folder_rel" },
  { table: "data_sync_held", field: "user_id", index: "by_user_path_device" },
  { table: "data_sync_switches", field: "user_id", index: "by_user_at" },
  { table: "vault_mirrors", field: "user_id", index: "by_user" },
  { table: "vault_notes", field: "user_id", index: "by_user_vault_device" },
  { table: "inbox_buckets", field: "user_id", index: "by_user_id" },
  { table: "bucket_assignments", field: "user_id", index: "by_user_id" },
  { table: "inbox_hides", field: "user_id", index: "by_user" },
  { table: "conversations", field: "author_user_id", index: "by_author" },
  { table: "conversations", field: "wait_up_person", index: "by_wait_up_person" },
  { table: "pending_messages", field: "owner_user_id", index: "by_owner_created" },
  { table: "session_migrations", field: "user_id", index: "by_user_created" },
  { table: "migration_batches", field: "user_id", index: "by_user_created" },
  { table: "move_rehearsals", field: "user_id", index: "by_user_created" },
  { table: "temporary_sessions", field: "user_id", index: "by_user_session" },
  { table: "temporary_session_settings", field: "user_id", index: "by_user" },
  { table: "deleted_sessions", field: "user_id", index: "by_user_session" },
  { table: "session_starts", field: "user_id", index: "by_user_started" },
  { table: "side_answers", field: "user_id", index: "by_user" },
  { table: "session_decisions", field: "user_id", index: "by_user_status" },
  { table: "decision_inbox", field: "user_id", index: "by_user_status" },
  { table: "decision_stacks", field: "scope_user_id", index: "by_scope_user" },
  { table: "pending_permissions", field: "owner_user_id", index: "by_owner_resolved" },
  { table: "permission_rules", field: "user_id", index: "by_user_project" },
  { table: "authority_events", field: "actor_user_id", index: "by_actor_created" },
  { table: "guest_suggestions", field: "author_user_id", index: "by_author_conversation" },
  { table: "anchors", field: "scope_user_id", index: "by_scope_user" },
  { table: "anchors", field: "bot_user_id", index: "by_bot_user" },
  { table: "org_roles", field: "scope_user_id", index: "by_scope_user" },
  { table: "org_proposals", field: "scope_user_id", index: "by_scope_user" },
  { table: "user_skills", field: "user_id", index: "by_user" },
  { table: "user_repo_icons", field: "user_id", index: "by_user_repo" },
  { table: "project_repo_links", field: "user_id", index: "by_user_repo" },
  { table: "repo_sources", field: "user_id", index: "by_user_root" },
  { table: "checkout_flows", field: "user_id", index: "by_user_root" },
  { table: "repository_flows", field: "user_id", index: "by_user" },
  { table: "change_story_inputs", field: "owner_id", index: "by_owner" },
  { table: "initiatives", field: "user_id", index: "by_user_id" },
  { table: "saved_views", field: "user_id", index: "by_user_id" },
  { table: "mods", field: "user_id", index: "by_user_name" },
  { table: "mod_state", field: "user_id", index: "by_user" },
  { table: "signin_autofill", field: "user_id", index: "by_user_workspace" },
  { table: "assistant_turns", field: "user_id", index: "by_user_status" },
  { table: "assistant_rules", field: "user_id", index: "by_user_tool" },
  { table: "chat_channel_members", field: "user_id", index: "by_user" },
  { table: "view_follows", field: "follower_id", index: "by_follower" },
  { table: "view_follows", field: "leader_id", index: "by_leader" },
  { table: "call_members", field: "user_id", index: "by_user" },
  { table: "call_invites", field: "from_user", index: "by_from_status" },
  { table: "call_invites", field: "to_user", index: "by_to_status" },
  { table: "call_guest_links", field: "created_by", index: "by_creator_told" },
  { table: "transcripts", field: "started_by", index: "by_creator_started" },
  { table: "voiceprints", field: "user_id", index: "by_user" },
  { table: "meeting_bots", field: "user_id", index: "by_user_created" },
  { table: "meeting_calendar_events", field: "user_id", index: "by_user_starts" },
  { table: "meeting_bot_prefs", field: "user_id", index: "by_user" },
];

// Rows an account gathers by being signed in and looked at, or that only
// describe something held, before its person has made, joined or connected
// anything. A setup token is one: the web's first run makes it on sight, and a
// machine that used it is a `devices` row.
export const BOOKKEEPING: ReadonlySet<string> = new Set([
  // Signing in and syncing.
  "authSessions", "authAccounts", "api_tokens", "work_email_codes", "client_state", "rate_limits", "sync_cursors", "change_log",
  "local_view_heads", "local_command_receipts",
  // The old reader key of a row that went back to its owner; the row itself is held.
  "replaced_workspace_keys",
  // What a machine or a connection reports; the machine or connection itself is held.
  "daemon_commands", "daemon_command_claims", "daemon_logs", "execution_daemon_boots", "relay_heartbeats", "machine_resources",
  "harness_changes", "device_account_names", "recovery_passes", "capability_state", "capability_observation", "mcp_bearer_reads",
  "mcp_calls", "mod_calls", "whisk_mail_receipts", "imsg_event_receipts", "account_limits", "account_meter_days",
  // A code to pair a phone, until it is used; the paired phone is held.
  "phone_pair_tokens",
  // Being told things, and looking at them.
  "notifications", "push_outbox", "push_ring", "live_activities", "user_presence", "doc_presence", "view_states",
  "session_views", "session_reads", "session_viewer_triage", "dialog_alerts", "chat_reads", "chat_thread_views", "thread_reads", "call_hangups",
  "call_media_grants", // Expiring media seats, indexed by user for revocation.
  // What sessions leave behind; the session itself is held.
  "session_metrics", "session_recaps", "thread_state_events", "path_session_stats", "subagent_slots", "stable_context_spool",
  "agent_task_departures", // That a trigger was deleted or handed over; the triggers themselves are held.
  "run_failed_tells", "left_session_ids", "conversation_execution_heads", "terminal_frames", "terminal_clipboards", "browser_frames", "session_browser_tabs",
  // Counts and digests.
  "user_sends", "user_send_daily", "session_send_daily", "user_usage_daily", "user_activity_daily", "weekly_cards", "digests",
  "day_timelines", "suggestion_outcomes", "suggestion_profiles",
  // What the priority pass and the wallet write down; the priorities and any credit are held.
  "priority_pass_runs", "priority_pass_schedules", "priority_classifications", "priority_unfiled", "wallet_ledger",
]);

// userRefs.guard.test.ts fails on a table indexed by a person that is neither
// here nor bookkeeping.
export const HELD = [...USER_REFS, ...ALSO_HELD].filter((ref) => ref.index !== null && !BOOKKEEPING.has(ref.table));

/** Whether a row says its person has something. Everyone gets a free wallet
 *  on first use, so one counts from the first money in it. */
function counts(table: string, row: any): boolean {
  return table !== "wallets" || row.topup_usd !== 0 || !!row.stripe_customer_id || !!row.stripe_subscription_id;
}

// The fields of the user row that say nothing about what its person has:
// signing in and opening the app fill them, or they are plain switches the
// account that is opened has its own of. A value in any other field (a claimed
// handle, a bio, another address, an encryption key) is something held, so a
// new field counts until it is listed here.
export const PLAIN_USER_FIELDS: ReadonlySet<string> = new Set([
  "email", "emailVerificationTime", "name", "image", "created_at", "timezone",
  "push_token", "voip_push_token", "notifications_enabled", "notification_preferences",
  "email_unsub_token", "email_digest_last_sent_at", "idle_digest_state", "team_conversations_last_seen",
  "theme", "status", "walkie_pref", "walkie_snoozed_until",
]);

const GITHUB_FIELDS = ["github_id", "github_username", "github_avatar_url", "github_access_token", "github_scopes"];

const isBlank = (value: unknown): boolean => value == null || value === "" || value === false
  || (typeof value === "object" && Object.keys(value).length === 0);

/** Whether the user row itself holds something. A GitHub sign-in fills the
 *  GitHub fields; linked any other way, or allowed more than a sign-in asks
 *  for, they are a connection the person made. */
async function rowHolds(ctx: Pick<QueryCtx, "db">, user: Doc<"users">): Promise<boolean> {
  const filled = Object.entries(user).filter(([field, value]) => !field.startsWith("_") && !PLAIN_USER_FIELDS.has(field) && !isBlank(value)).map(([field]) => field);
  if (filled.some((field) => !GITHUB_FIELDS.includes(field))) return true;
  if (filled.length === 0) return false;
  if (user.github_scopes?.some((scope) => !(GITHUB_SIGN_IN_SCOPES as readonly string[]).includes(scope))) return true;
  const logins = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", user._id).eq("provider", "github")).collect();
  return !logins.some((login) => login.providerAccountId === user.github_id);
}

/** Whether the account has anything its person made, joined, asked for or
 *  connected: on the user row, and in every table indexed by a person. */
export async function accountHolds(ctx: Pick<QueryCtx, "db">, userId: Id<"users">): Promise<boolean> {
  const user = await ctx.db.get(userId);
  if (user && (await rowHolds(ctx, user))) return true;
  for (const { table, field, index } of HELD) {
    const row = await (ctx.db as any).query(table).withIndex(index, (q: any) => q.eq(field, userId)).first();
    if (row && counts(table, row)) return true;
  }
  return false;
}
