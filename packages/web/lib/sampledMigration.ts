import { isClosedSession } from "@codecast/shared/contracts";
import type { InboxSession } from "../store/inboxStore";
import type { MigrationCandidate } from "./migrationPlan";

// When the account-wide query fails, only offer independent conversations
// seen on the source machine. The server still checks every selected row.
export function sampledMigrationCandidates(
  inbox: InboxSession[], viewer: string | undefined, sourceId: string, sampled: Set<string>,
): MigrationCandidate[] {
  if (!viewer) return [];
  return inbox.filter(s =>
    s.user_id === viewer && s.owner_device_id === sourceId && sampled.has(s.session_id) &&
    s.status !== "completed" && !s.inbox_pinned_at && !s.inbox_killed_at && !isClosedSession(s) &&
    !s.is_subagent && !s.parent_conversation_id && !s.workflow_run_id && !s.migration_batch_id
  ).map(s => ({
    _id: s._id, short_id: null, title: s.title ?? null,
    owner_device_id: sourceId, agent_type: s.agent_type, project_path: s.project_path ?? null,
    worktree_name: s.worktree_name ?? null, worktree_branch: s.worktree_branch ?? null,
    updated_at: s.updated_at, has_pending_messages: s.has_pending,
    migration: null, cloud_placement: s.cloud_placement ?? null,
    inbox_stashed_at: s.inbox_stashed_at ?? null, inbox_dismissed_at: s.inbox_dismissed_at ?? null,
  })).sort((a, b) => b.updated_at - a.updated_at);
}
