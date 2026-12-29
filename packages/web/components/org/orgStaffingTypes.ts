// The staffing contract as the client reads it (docs/architecture/org-staffing.md
// S3, S4). `org.health` and the `org_proposals` rows land in the store in these
// shapes; the pane, the fixture, the model helpers and the store slots agree
// on one definition here.
import type { HealthFlag } from "@codecast/shared/contracts/orgCapacity";
import type { RoleArea } from "@codecast/shared/contracts/orgAreas";
import type { OrgAppliedDiffRow } from "@codecast/shared/contracts/orgChange";
import type { OrgAsk, OrgChange, OrgChangeAnswer, OrgChangeKind, OrgChangeReply, OrgChangeRevision, OrgChangeStatus, OrgEvidenceLink, OrgProposalMode, OrgProposalThread } from "@codecast/shared/contracts/orgProposal";

export type { HealthFlag, RoleArea, OrgAsk, OrgChange, OrgChangeKind, OrgChangeRevision, OrgChangeStatus, OrgEvidenceLink, OrgProposalThread };

// ---------------------------------------------------------------- org.health

export type OrgRoleHealth = {
  role_id: string;
  short_id: string;
  handle: string;
  /** What reached the seat this week (orgCapacity.RoleLoad): the counts the overloaded flag reads. */
  load: { items_per_day: number; decisions_per_day: number; live_hands: number; direct_reports: number; open_stalls: number; cap_hit_days: number };
  /** What the scope holds today (orgCapacity.RoleLedger): context, never load. */
  ledger: { open_tasks: number; in_flight: number; active_plans: number };
  /** Which rows the load and the ledger were counted from, and by what rule. */
  counted?: { rule: "scope" | "remainder"; projects: number; plans: number; tasks: number; complete: boolean; note: string };
  spend: {
    wakes_today: number; wakes_7d_avg: number; wakes_cap: number | null; tokens_today: number; tokens_7d_avg: number | null; tokens_cap: number | null; cap_hits_7d: number;
    /** Delivered wakes by UTC day (YYYY-MM-DD) over the week. */
    wakes_by_day?: Record<string, number>;
  };
  flow: {
    decisions_7d: number;
    median_recommend_min: number | null;
    done_7d: number;
    /** done_7d by UTC day of the close; decisions_7d by UTC day of the ask. */
    done_by_day?: Record<string, number>;
    decisions_by_day?: Record<string, number>;
    handoffs_7d: { done: number; blocked: number; needs_context: number };
    review_stalls: number;
    sends_7d: { to: { role_id: string; n: number }[]; from: { role_id: string; n: number }[] };
    /** The fix loop: defects its runs introduced (szz signals), promises it owns, hands that finished with a concern. */
    bugs_introduced_30d?: number;
    promises_open?: number;
    promises_overdue?: number;
    done_with_concerns_7d?: number;
  };
  last_move_at: number | null;
  idle_days: number;
  flags: HealthFlag[];
  /** The area as a person reads it (org-staffing.md S29). Absent from a server older than S29. */
  area?: RoleArea;
  name?: string;
  status?: "active" | "paused" | "retired";
};

export type OrgPersonHealth = {
  user_id: string;
  direct_roles: number;
  decisions_waiting: { n: number; oldest_min: number };
  flags: HealthFlag[];
};

export type OrgCompanyHealth = {
  unowned_projects: { id: string; title: string }[];
  /** Several roles list the project and it names none as its lead (R4); the
   *  handles of the roles that watch it. Absent from a server older than W7. */
  watched_without_lead?: { id: string; title: string; roles: string[] }[];
  unfiled_tasks: number;
  plans_without_goal: { id: string; title: string; short_id?: string }[];
  projects_without_charter: { id: string; title: string }[];
  flags: HealthFlag[];
};

export type OrgHealth = {
  roles: OrgRoleHealth[];
  people: OrgPersonHealth[];
  company: OrgCompanyHealth;
  generated_at: number;
};

// ---------------------------------------------------------------- proposals

export type OrgProposalChange = {
  _id: string;
  proposal_id: string;
  seq: number;
  change: OrgChange;
  rationale: string;
  evidence: OrgEvidenceLink[];
  expected_effect?: string;
  risk?: string;
  status: OrgChangeStatus;
  edits?: Record<string, unknown>;
  decided_by?: string;
  decided_at?: number;
  applied_note?: string;
  applied_at?: number;
  /** What the accept moved (S39): the log's before and after, cut to the
   *  fields a card draws. Absent on a row accepted before the field, on a
   *  skip, on an apply that moved nothing and on a limit. */
  applied_diff?: OrgAppliedDiffRow[];
  /** What this row needs from, or gives to, another row of the proposal (orgChangeDependencies). */
  depends?: string;
  /** What the author's revise did to this row (S18): removed (the row stays,
   *  struck), amended (`before` is what it read as) or added. */
  revision?: OrgChangeRevision;
  /** The person's answer to this change (S39): a rejection's or a note's
   *  words, or an approval that carried words. Shown while `reply.at` is
   *  later than `revision.at`; an amend makes the row answerable again. */
  reply?: OrgChangeReply;
  /** The author's answer to a question on this change (`cast org revise --answer`). */
  answer?: OrgChangeAnswer;
};

/** Who wrote a proposal (S15). The server stores kind and id; the rest is
 *  what a pill needs and is filled by the server when it enriches, else by
 *  the web from the store (a session row, the org tree's role row). */
export type OrgProposalAuthor = {
  kind: "role" | "session" | "user";
  id: string;
  /** A role's or a person's name; a session's title. */
  name?: string;
  /** "jx7abcd" for a session, "or-N" for a role. */
  short_id?: string;
  /** A session's title, when the server names it apart from `name`. */
  title?: string;
  /** A role's handle and avatar key (orgAvatars). */
  handle?: string;
  avatar?: string;
};

export type OrgProposalPointer = { id: string; short_id: string; status: "open" | "resolved" | "withdrawn"; created_at: number };

export type OrgProposalRow = {
  _id: string;
  short_id: string;
  team_id?: string;
  scope_user_id?: string;
  author: OrgProposalAuthor;
  title: string;
  summary_md: string;
  mode: OrgProposalMode;
  status: "open" | "resolved" | "withdrawn";
  evidence_doc_id?: string;
  /** Supersession (S4): the proposal this one replaces, and the newer one
   *  that replaced this; both named by the server on list and get. */
  supersedes?: OrgProposalPointer;
  superseded_by?: OrgProposalPointer;
  created_at: number;
  resolved_at?: number;
  /** When the author applied its own changes as it posted them (a role a
   *  person let start work on its own filing sessions, or hiring freely). */
  applied_by_author?: number;
  /** The author's thread bound to this proposal (S18): the pane embeds it.
   *  null = a person posted it and there is no agent to talk to. Absent on a
   *  row from before the field: the web derives it from the author. */
  thread?: OrgProposalThread | null;
  /** What the proposal asks of the person (S19), a partition of its changes
   *  by seq. The server fills it on list and get; a row cached from before
   *  that derives it (staffingAsks.proposalAsks). */
  asks?: OrgAsk[];
  /** The person's words on the whole proposal (S39): a reply's note that
   *  named no change, the latest one. The ledger's closing row says it after
   *  the send ("You: …"). Absent until a person writes one. */
  reply?: OrgChangeReply;
  /** The changes this reader may not read, by seq: they quote a charter limited to its owner (closedProposal). */
  closed?: number[];
  /** orgProposals.list and get both stamp these. */
  link?: string;
  counts?: { total: number; decided: number; applied: number; failed: number; skipped: number };
  /** The proposal's changes, in seq order: the `orgProposalChanges` store
   *  collection joined by proposal_id (orgProposals.get feeds it). */
  changes: OrgProposalChange[];
};

/** A row as orgProposals.list returns it and the `orgProposals` collection
 *  holds it: the proposal without its changes. */
export type OrgProposalListRow = Omit<OrgProposalRow, "changes">;

/** Join the two collections into the rows the pane reads. */
export function joinProposals(rows: Record<string, OrgProposalListRow>, changes: Record<string, OrgProposalChange>): OrgProposalRow[] {
  const byProposal = new Map<string, OrgProposalChange[]>();
  for (const c of Object.values(changes)) {
    const list = byProposal.get(c.proposal_id) ?? [];
    list.push(c);
    byProposal.set(c.proposal_id, list);
  }
  return Object.values(rows).map((p) => ({ ...p, changes: (byProposal.get(p._id) ?? []).sort((a, b) => a.seq - b.seq) }));
}

// The handle and birth name live in the shared contract (orgLead.ts), with
// the legacy handle rule every reader needs; re-exported for the web's imports.
export { HEAD_OF_PEOPLE_HANDLE, HEAD_OF_PEOPLE_NAME, isHeadOfPeopleRole } from "@codecast/shared/contracts/orgLead";
import { roleIdentity, type RoleIdentity } from "@codecast/shared/contracts/orgIdentity";
export { roleIdentity, type RoleIdentity };

/** How a role is named on every web surface (S30): its given name, with its
 *  title (and an assistant's reach) as the subtitle. The tree names teams, so an
 *  assistant for a team reads "Executive Assistant, <team>". `characters`
 *  false (the viewer turned them off) names it by the subtitle alone: then
 *  `name === subtitle`, and a surface printing both prints it once. */
export function roleWords(role: { _id: string; name: string; handle: string; avatar?: string | null; given_name?: string | null; assistant?: any; scope_type?: "team" | "user"; team_id?: string }, teamName?: string | null, characters = true): RoleIdentity {
  return roleIdentity(role, { teamName: teamName ?? null, characters });
}
