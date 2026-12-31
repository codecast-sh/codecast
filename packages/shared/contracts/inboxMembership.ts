// Inbox membership identity: which rows can be their own inbox member, which
// roll up to a parent, and which pending asks lift a session. Split out of
// inboxProjection.ts, which re-exports it.

import { isPriorityCard } from "./priorityCard";

// Lifted from convex/inboxFilters.ts so the server scan and every replica run
// ONE implementation (design C4); convex re-exports these back.
export const NOISE_TITLE_PREFIXES = ["[Using:", "[Request", "[SUGGESTION MODE:"] as const;

export function isNoiseTitle(title: string | null | undefined): boolean {
  const t = title?.trim() || "";
  if (!t) return false;
  if (t.toLowerCase() === "warmup") return true;
  return NOISE_TITLE_PREFIXES.some((p) => t.startsWith(p));
}

// A row that can never be its own projection member: subagents, workflow subs,
// and rows with a parent pointer but no parent message (orphans). Their state
// surfaces only on the parent (asking rollup, producing grace). The exception
// is a nested row the person ADOPTED (inbox_adopted_at): they talked to it
// (a flow station opened from its decision, or a message they sent it), so it
// stands alone in their inbox like any session instead of riding a parent
// they never see (a flow's run log is never listed).
export interface InboxRowIdentity {
  /** The owners model applies to the row (shared underOwnersModel). */
  owners_model?: boolean | null;
  is_subagent?: boolean | null;
  is_workflow_sub?: boolean | null;
  parent_conversation_id?: unknown;
  parent_message_uuid?: string | null;
  inbox_adopted_at?: number | null;
}

// A workflow run's own log: the conversation a run opens for itself to carry
// its step events (is_workflow_primary, born with the run). Nobody talks in it
// and its record lives on the run page, so it is never a row in any list a
// person browses (inbox, feed, search); a direct link still opens it. Its
// session id is no marker: born wf-<runId>, the daemon can rebind it to a real
// one. A person's own session that hosts a run carries the run pointer
// (workflow_run_id) only, never the flag (unmarkRunHosts repaired the old ones).
//
// An expired temporary session (temporary_expired_at, set by the server's sweep)
// is held out the same way for a day, until its owner keeps it or its rows are
// deleted. A list that asks isRunLog (the inbox projection, shouldShowInInbox, the
// web working set) leaves it out, and the access checks refuse a direct read of
// it, its owner's too. A list that reads the conversations table itself and asks
// neither shows it until its rows are deleted.
export interface RunLogIdentity {
  is_workflow_primary?: boolean | null;
  workflow_run_id?: unknown;
  temporary_expired_at?: number | null;
}

export function isRunLog(conv: RunLogIdentity): boolean {
  if (conv.temporary_expired_at != null) return true;
  return !!conv.is_workflow_primary && !!conv.workflow_run_id;
}

/** Nested by identity (a subagent, a workflow sub, an orphan), adopted or not. */
export function isNestedIdentity(conv: InboxRowIdentity): boolean {
  if (conv.is_subagent === true) return true;
  if (conv.is_workflow_sub === true) return true;
  if (conv.parent_conversation_id && !conv.parent_message_uuid) return true;
  return false;
}

/** A nested row the person adopted: it stands alone (InboxRowIdentity). */
export function isAdoptedChild(conv: InboxRowIdentity): boolean {
  return !!conv.inbox_adopted_at && isNestedIdentity(conv);
}

// Under the owners model (team feature session_owners) no row's membership
// rides a parent: a row is a member of exactly its owners' inboxes. The server
// stamps owners_model only on a row the model applies to: that IS the marker.
export function underOwnersModel(row: { owners_model?: boolean | null }): boolean {
  return row.owners_model === true;
}

export function isOrphanOrSubagent(conv: InboxRowIdentity): boolean {
  return isNestedIdentity(conv) && !conv.inbox_adopted_at && !underOwnersModel(conv);
}

// The parent a child's state rolls up to (its open ask lifts the parent into
// QUESTIONS; its producing status keeps the settled parent working). ONE rule
// for the server pool grouping (groupPoolChildren) and the replica's asking
// derivation, so a parent can never be lifted on one side only:
//   - a row that is never its own member (isOrphanOrSubagent) rolls up to its
//     parent_conversation_id;
//   - a plan handoff (parent pointer + parent message, not a subagent) is its
//     own member and speaks for itself — no rollup;
//   - an agent-team teammate (spawned_by + agent_team_name, no parent pointer)
//     is its own member AND rolls up to its lead: the lead card is where the
//     team's asks surface.
export interface RollupRow extends InboxRowIdentity {
  spawned_by_conversation_id?: unknown;
  agent_team_name?: string | null;
  agent_name?: string | null;
  /** The role this session reports to (a role's session). */
  org_role_id?: unknown;
  /** Set when the row IS a role's standing session. */
  standing_role_id?: unknown;
  /** A nested child of this row is live (the overlay's child_live fact). */
  child_live?: boolean | null;
  /** The stash stamp of the lead whose stash took this row down (stashRideLeadOf). */
  inbox_stash_ride?: number | null;
  /** Read off the LEAD's row by stashRideLeadOf: the stash the ride is keyed to. */
  inbox_stashed_at?: number | null;
  /** The role put this session in front of the person; it stands alone again. */
}

// Riding a stashed lead. A stash of a lead takes the members of its nested
// group that are inbox rows of their own (teammates, plan handoffs, adopted
// children, every child under the owners model) by marking them with the
// lead's stash stamp (inbox_stash_ride), never with a stash of their own: the
// stash is the person's act on the lead, not on each child. While the lead is
// still in that stash the child takes the lead's placement (settleRiders);
// once the lead comes back by any path its stamp no longer matches, the ride
// ends with no write, and the child files on its own facts again, nested
// under its lead. A child carrying its own act (a pin, a stash, a dismiss)
// keeps it (RIDE_KEEPS_OWN), and one asking the person stands on its own.
// A child riding only its lead's stash (stashRideLeadOf) that asks the person
// stands on its own: an ask always brought a stashed child back.
export function asksOffStashRide(row: RollupRow | undefined): boolean {
  return !!row && row.inbox_stash_ride != null && !rollupParentIdOf(row);
}

export function stashRideLeadOf(row: RollupRow, rowOf: (id: string) => RollupRow | undefined): string | null {
  if (row.inbox_stash_ride == null) return null;
  const leadId = stashRideLeadIdOf(row);
  return leadId && rowOf(leadId)?.inbox_stashed_at === row.inbox_stash_ride ? leadId : null;
}

/** The lead whose stash a row can ride: its parent, or its team's lead. */
export function stashRideLeadIdOf(row: RollupRow): string | null {
  if (row.parent_conversation_id) return String(row.parent_conversation_id);
  return row.spawned_by_conversation_id && row.agent_team_name && row.agent_name !== "team-lead" ? String(row.spawned_by_conversation_id) : null;
}

/** The stash a row is under: its own, or its lead's while it rides it and the
 *  lead still holds it. Every reader asking "is this row stashed" asks this
 *  (server lib/stashRide stashedAtWithRide loads the lead), never the row's
 *  own inbox_stashed_at alone. */
export function stashedAtOf(row: RollupRow, lead: { inbox_stashed_at?: number | null } | null | undefined): number | null {
  if (row.inbox_stashed_at) return row.inbox_stashed_at;
  return row.inbox_stash_ride != null && lead?.inbox_stashed_at === row.inbox_stash_ride ? row.inbox_stash_ride : null;
}

export function rollupParentIdOf(row: RollupRow): string | null {
  if (underOwnersModel(row)) return null;
  if (row.parent_conversation_id) {
    return isOrphanOrSubagent(row) ? String(row.parent_conversation_id) : null;
  }
  if (row.agent_team_name && row.agent_name !== "team-lead" && row.spawned_by_conversation_id) return String(row.spawned_by_conversation_id);
  return null;
}

// Whether a pending `cast decide` row lifts its session into QUESTIONS (and
// counts in the queue, its badge and /questions). ONE rule for the server's
// pending-decide set and the replica's, so a session is never lifted on one
// side only. A blocking ask parks its session, so it waits on a person. An
// advisory ask does not: the agent is already working on its default, so it
// stays inside its own session and never interrupts. The exception is a row
// someone filed into a named stack on purpose, which is where "answer all
// defaults" resolves advisories.
export interface StackedAskRow {
  status: string;
  blocking?: boolean;
  stack_id?: unknown;
}

export function isStackedAsk(d: StackedAskRow): boolean {
  return d.status === "pending" && (!!d.blocking || !!d.stack_id);
}

// Whether a stacked ask lifts the session it sits in as asking. A priority
// card is in its person's queue (isStackedAsk) but is not the question of the
// session it sits in, so it lifts nothing (THE RULE on isPriorityCard,
// contracts/priorityCard.ts). ONE rule for the server's pending-decide set and
// the replica's.
export function liftsAskingSession(d: StackedAskRow & { priority_card?: unknown }): boolean {
  return isStackedAsk(d) && !isPriorityCard(d);
}

// Whether an answered ask still takes a person's answer. A person may go back
// to a decision they or a stack policy answered and change it: the new answer
// reaches the agent as one more message naming the answer it replaces (on an
// advisory ask the agent went ahead on its default; on a blocking one it
// resumed on the first answer and now corrects course). What stays settled is
// what a later message cannot change: a gate on a run (its run already routed
// on the answer), a command run (it already ran), an access approval (the
// action on the person's accounts already happened), a silent card (it
// delivers nothing), an approval card (it is answered once: its answer merges,
// revises or drops the change), a plan review (it names one round, and a
// change of mind is said on the next), and a role's answer under a grant
// (reopened through its own path). ONE rule for the dispatch guard, the server's settle hook and the
// web store, so no rail accepts what another refuses.
export interface ChangeableAnswerRow {
  status: string;
  workflow_run_id?: unknown;
  answered_by?: { kind: string } | null;
  run?: unknown;
  category?: string;
  silent?: boolean;
  approval_card?: boolean;
  plan_review?: unknown;
}

export function answerOpenToChange(d: ChangeableAnswerRow): boolean {
  return d.status === "answered" && !d.workflow_run_id && !d.run && d.category !== "access" && !d.silent && !d.approval_card && !d.plan_review && d.answered_by?.kind !== "role";
}

// ── The owners model (team feature session_owners) ─────────────────────────
//
// Under the flag a session is in the inbox of exactly its owners, and an agent
// owner (its role, or the session it works for) answers its waits. The
// server stamps the owners fields on an inbox row only when the model applies
// to it (enrichInboxSessionRow), so `owners_model` IS the marker: a row
// without it places and lists exactly as before the flag. Every replica and
// the server read these few row fields, never the flag itself. A row carries
// no owner list: whether it is the viewer's is owned_by_me (an owner row of
// theirs, or a wait that escalated to them), or their being its implicit
// starter. Who else owns it is the owners read (sessionOwnership listOwnersFor).
export interface OwnersModelRow extends DialogStamps {
  /** The model applies to this row (the session's team, or its runner's, has session_owners). */
  owners_model?: boolean | null;
  /** The viewer holds an owner row (stampInboxViewerFields). */
  owned_by_me?: boolean | null;
  /** The person who owns it only because nothing else does (shared ownersOf implicitStarter). */
  implicit_owner?: string | null;
  /** The role that owns it. */
  org_role_id?: unknown;
  /** The session that owns it: the one that started it, until released. */
  owner_session_id?: unknown;
  /** When its current wait reached its people (server time): the agent owner could not be told, or passed it up. */
  wait_up_at?: number | null;
  /** The message count that wait was at: a later message is the next turn, which hands the waits back to the agent. */
  wait_up_count?: number | null;
  /** Who the wait reached when no person owns it (shared waitAudience): the human who started it, or the person its role's line ends at. */
  wait_up_person?: string | null;
  message_count?: number | null;
  /** The person's own filing (the replica's spelling, current per userRestOf). */
  user_rest?: string | null;
  /** The waiting episode the needs-input push last covered: "<message_count>:<kind>" (escalatedAsks). */
  needs_input_notified_key?: string | null;
}

/** The stamps of the terminal's own dialog a row shows (openDialogOf). A type,
 *  not an interface: a row built on it is read as a plain record too. */
export type DialogStamps = {
  dialog_count?: number | null;
  dialog_key?: string | null;
  dialog_machine?: string | null;
  /** When its card was written: which opening of it this is, whatever count it stands at. */
  dialog_at?: number | null;
};
type DialogRow = DialogStamps & { message_count?: number | null };

/** The terminal's own dialog on the row's screen: which one on which machine,
 *  and the machine's name. A count, as waitReachedPeople is: the next message,
 *  the daemon's close included, ends it on every replica at once. */
export function openDialogOf(row: DialogRow): { key: string; machine: string | null } | null {
  if (row.dialog_count == null || !row.dialog_key || (row.message_count ?? 0) > row.dialog_count) return null;
  return { key: row.dialog_key, machine: row.dialog_machine ?? null };
}

/** An open terminal dialog asks for as long as it is on screen: past the trust
 *  its session's quiet status loses (trustedStatusAt), until the process stops. */
export function dialogAsks(row: DialogRow, agentStatus: string | null | undefined): boolean {
  return agentStatus !== "stopped" && !!openDialogOf(row);
}

/** The dialog stamps an inbox row carries: what openDialogOf reads, and which opening it is. */
export const dialogRowFields = (conv: DialogStamps) => ({
  dialog_count: conv.dialog_count ?? null,
  dialog_key: conv.dialog_key ?? null,
  dialog_machine: conv.dialog_machine ?? null,
  dialog_at: conv.dialog_at ?? null,
});

/** The current wait reached the people: stamped, and no message since. A
 *  count, not a clock, so the server's stamp and a machine's message times
 *  never meet in one comparison. */
export function waitReachedPeople(row: OwnersModelRow): boolean {
  return row.wait_up_count != null && (row.message_count ?? 0) <= row.wait_up_count;
}

/** The current escalation is an ask the person answers in place: a
 *  permission prompt or an open question. Read off the waiting episode's own
 *  key (needs_input_notified_key, "<message_count>:<kind>"), which the
 *  needs-input push and the daemon's permission push both write for the
 *  episode they cover, so a row the escalated window seats, which reads no
 *  liveness, still files under questions. Only an episode at the row's
 *  current message count counts. A terminal dialog asks for as long as it is
 *  open, whatever the session's liveness reads. */
export function escalatedAsks(row: OwnersModelRow): boolean {
  if (openDialogOf(row)) return true;
  if (!underOwnersModel(row) || !waitReachedPeople(row) || !row.needs_input_notified_key) return false;
  const sep = row.needs_input_notified_key.indexOf(":");
  const count = Number(row.needs_input_notified_key.slice(0, sep));
  const kind = row.needs_input_notified_key.slice(sep + 1);
  return count === (row.message_count ?? 0) && (kind === "permission_blocked" || kind === "awaiting_input");
}

/** The stamps to clear once a message follows an escalation: it has ended
 *  (waitReachedPeople), so its person's inbox and the escalation index drop
 *  it, and a terminal dialog's with them. Empty while they stand or when there
 *  are none. */
export function endedEscalationPatch(conv: { wait_up_count?: number | null; dialog_count?: number | null }, messageCount: number): Record<string, undefined> {
  return {
    ...(conv.wait_up_count != null && messageCount > conv.wait_up_count ? { wait_up_at: undefined, wait_up_count: undefined, wait_up_person: undefined } : {}),
    ...(conv.dialog_count != null && messageCount > conv.dialog_count ? { dialog_count: undefined, dialog_key: undefined, dialog_machine: undefined, dialog_at: undefined, dialog_route: undefined } : {}),
  };
}

/** The row is in the viewer's inbox under the model: they hold an owner row,
 *  they own it as its implicit starter, or its current wait reached them
 *  (read off the row, so the next message drops it at once on every
 *  replica). */
export function isInboxMember(row: OwnersModelRow, viewerId: string | { toString(): string } | null | undefined): boolean {
  if (!viewerId || !underOwnersModel(row)) return false;
  const me = viewerId.toString();
  return !!row.owned_by_me || String(row.implicit_owner ?? "") === me
    || (String(row.wait_up_person ?? "") === me && waitReachedPeople(row));
}

/** A child its session still owns, drawn on that session's card only: one rule
 *  for the server's feeders and the web nest. */
export function ridesParentCard(row: OwnersModelRow & { parent_released_at?: number | null }, viewerId: string | { toString(): string } | null | undefined): boolean {
  return underOwnersModel(row) && !!row.owner_session_id && !row.org_role_id && !row.parent_released_at && !isInboxMember(row, viewerId);
}

export type InboxAgentOwner = { kind: "role"; id: string } | { kind: "session"; id: string };

/** The agent that owns the row under the model: its role, else the session
 *  that started it. Null off the model or with no agent owner. */
export function agentOwnerOfRow(row: OwnersModelRow): InboxAgentOwner | null {
  if (!underOwnersModel(row)) return null;
  if (row.org_role_id) return { kind: "role", id: String(row.org_role_id) };
  if (row.owner_session_id) return { kind: "session", id: String(row.owner_session_id) };
  return null;
}

/** An agent owner answers what this row waits on: it files under dormant
 *  ("With <owner>") and rings nobody, until the wait reaches its people. */
export function agentAnswersRow(row: OwnersModelRow): boolean {
  return !!agentOwnerOfRow(row) && !waitReachedPeople(row);
}

/** The session's current settle reached the session it reports to: the server
 *  told its lead (hand_wake_notified_key holds the episode's message count, as
 *  workerSettle and the route-up write it), or the session reported to its
 *  lead itself during its latest turn (`cast send`, reported_to_parent_at).
 *  Read off the doc by the server; rows carry the answer as owner_told. */
export function ownerToldThisEpisode(conv: {
  hand_wake_notified_key?: string | null;
  message_count?: number | null;
  reported_to_parent_at?: number | null;
  last_turn_at?: number | null;
}): boolean {
  const key = conv.hand_wake_notified_key;
  if (key && Number(key.slice(0, key.indexOf(":"))) === (conv.message_count ?? 0)) return true;
  return conv.reported_to_parent_at != null && conv.last_turn_at != null && conv.reported_to_parent_at >= conv.last_turn_at;
}

/** What says whether a released subagent is finished: the agent's pin, what it took on since, and the owners' changes. */
export interface FinishedChildFacts extends OwnersModelRow {
  thread_state_status?: string | null;
  thread_state_at?: number | null;
  /** The machine's turn it took after its done pin, while that turn runs (convex lib/pinReopened). */
  pin_reopened_at?: number | null;
  has_pending_messages?: boolean | null;
  last_turn_origin?: string | null;
  /** When someone last changed its owners; a release its parent's end brought leaves it. */
  owners_changed_at?: number | null;
  parent_released_at?: number | null;
}

/** A subagent its parent's end released, and which is finished: its done pin
 *  stands, no turn has reopened it and no message waits to, no person opened
 *  its latest turn, and no wait of its own reached anyone. Its process often
 *  heartbeats on until it exits, and a dead parent's finished reviewers used
 *  to fill their starter's inbox. A machine's turn that ended with no new pin
 *  leaves the done pin standing (rowPinCarried). One a person released or
 *  wrote to is theirs, its answer to read. The server's nested window filters
 *  by the same facts (convex computeInboxSessions). */
export function finishedChild(row: FinishedChildFacts): boolean {
  return row.thread_state_status === "done"
    && row.thread_state_at != null
    && row.pin_reopened_at == null
    && !row.has_pending_messages
    && row.last_turn_origin !== "person"
    && (row.owners_changed_at ?? 0) < (row.parent_released_at ?? 0)
    && !waitReachedPeople(row);
}
