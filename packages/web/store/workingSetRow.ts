import type { WorkingSetRow } from "@codecast/shared/contracts";
import type { InboxSession } from "./inboxStore";

// Shared row fields membership and the fold never read: placement and the
// asking rule take them off the row themselves (projectableRowOf, askingOf).
type NotMembership = "child_live" | "user_rest" | "owner_session_id" | "needs_input_notified_key" | "dialog_count" | "dialog_key" | "dialog_machine" | "dialog_at";
// Every other field is required here: one left out reads as absent, and the
// replica then seats a row the server does not.
type EveryMembershipField = { [K in Exclude<keyof Required<WorkingSetRow>, NotMembership>]: WorkingSetRow[K] };

// THE row adapter: an InboxSession row as the shared WorkingSetRow — the
// membership/fold input, and the base projectableRowOf spreads its placement
// facts over, so the render path and the compare path read one mapping.
// Absent facts read as their honest fallback: a cached row that predates the
// `status` field can only be "active" | "completed" (the schema admits nothing
// else), and both are recent-window eligible, so "active" loses nothing. A
// legacy pin without its timestamp still holds its pinned seat. A covered
// row's queue flag is the server's fact, as is (the server classifies and
// folds on the raw conversations.has_pending_messages).
export function workingSetRowOf(s: InboxSession): EveryMembershipField {
  return {
    _id: s._id,
    status: s.status ?? "active",
    updated_at: s.updated_at ?? 0,
    message_count: s.message_count ?? 0,
    title: s.title ?? null,
    is_subagent: s.is_subagent ?? null,
    is_workflow_sub: s.is_workflow_sub ?? null,
    parent_conversation_id: s.parent_conversation_id || undefined,
    parent_message_uuid: s.parent_message_uuid ?? null,
    // A run's own log is never a member (isRunLog).
    is_workflow_primary: s.is_workflow_primary ?? null,
    workflow_run_id: s.workflow_run_id ?? null,
    inbox_killed_at: s.inbox_killed_at ?? null,
    inbox_closed_at: s.inbox_closed_at ?? null,
    temporary_expired_at: s.temporary_expired_at ?? null,
    inbox_pinned_at: s.inbox_pinned_at ?? (s.is_pinned ? (s.updated_at || 1) : null),
    inbox_dismissed_at: s.inbox_dismissed_at ?? null,
    inbox_stashed_at: s.inbox_stashed_at ?? null,
    inbox_snoozed_until: s.inbox_snoozed_until ?? null,
    inbox_adopted_at: s.inbox_adopted_at ?? null,
    inbox_stash_ride: s.inbox_stash_ride ?? null,
    has_pending_messages: s.has_pending ?? null,
    history_import: s.history_import ?? null,
    owned_by_me: s.owned_by_me ?? null,
    // The lead a teammate rides (rollupParentIdOf): the fold and the bucket
    // follow it in the shared computation.
    spawned_by_conversation_id: s.spawned_by_conversation_id ?? null,
    agent_team_name: s.agent_team_name ?? null,
    agent_name: s.agent_name ?? null,
    // The role a session rides (isUnderRole): same shared computation.
    org_role_id: s.org_role_id ?? null,
    standing_role_id: s.standing_role_id ?? null,
    // The owners model's marker and the facts its seats read (shared
    // nestedSeat, escalatedSeat).
    owners_model: s.owners_model ?? null,
    user_id: s.user_id ?? null,
    implicit_owner: s.implicit_owner ?? null,
    parent_released_at: s.parent_released_at ?? null,
    thread_state_status: s.thread_state_status ?? null,
    thread_state_at: s.thread_state_at ?? null,
    pin_reopened_at: s.pin_reopened_at ?? null,
    last_turn_origin: s.last_turn_origin ?? null,
    owners_changed_at: s.owners_changed_at ?? null,
    wait_up_at: s.wait_up_at ?? null,
    wait_up_count: s.wait_up_count ?? null,
    wait_up_person: s.wait_up_person ?? null,
  };
}
