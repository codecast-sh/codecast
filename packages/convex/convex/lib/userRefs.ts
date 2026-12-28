// Which rows belong to a person. Read by the account merge (admin_mergeUser.ts),
// which moves them, and by accountHolds, which asks whether there are any.
import type { Doc } from "../_generated/dataModel";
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
  { table: "secret_access_asks", field: "user_id", index: null },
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
  { table: "projects", field: "user_id", index: "by_user_id" },
  { table: "plans", field: "user_id", index: "by_user_id" },
  { table: "tasks", field: "user_id", index: "by_user_id" },
  { table: "orchestration_events", field: "user_id", index: "by_user_id" },
  { table: "progress_events", field: "user_id", index: "by_user_id" },
  { table: "docs", field: "user_id", index: "by_user_id" },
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
  { table: "review_comments", field: "author_user_id", index: null },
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
  { table: "artifacts", field: "user_id", index: "by_user" },
  { table: "session_owners", field: "user_id", index: "by_user" },
  { table: "team_join_requests", field: "user_id", index: "by_user_team" },
  { table: "passkeys", field: "user_id", index: "by_user" },
  { table: "phone_links", field: "user_id", index: "by_user" },
];

// Rows an account gathers by being signed in and looked at, before its person
// has made or joined anything. A setup token is one: the web's first run makes
// it on sight, and a machine that used it is a `devices` row.
const BOOKKEEPING = new Set([
  "authSessions", "authAccounts", "api_tokens", "client_state", "rate_limits", "sync_cursors", "daemon_commands", "daemon_logs",
  "session_metrics", "doc_presence", "local_view_heads", "local_command_receipts", "notifications", "digests", "day_timelines",
]);

const HELD = [...USER_REFS, ...ALSO_HELD].filter((ref) => ref.index !== null && !BOOKKEEPING.has(ref.table));

/** Whether the account has anything its person made, joined, asked for or connected. */
export async function accountHolds(ctx: Pick<QueryCtx, "db">, userId: Doc<"users">["_id"]): Promise<boolean> {
  for (const { table, field, index } of HELD) {
    const row = await (ctx.db as any).query(table).withIndex(index, (q: any) => q.eq(field, userId)).first();
    if (row) return true;
  }
  return false;
}
