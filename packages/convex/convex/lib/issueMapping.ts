// Field mapping and conflict policy for issue sync (S2, S3).
//
// Pure: no convex imports, no db, no fetch. Everything that decides WHAT a
// provider issue means for a task lives here so it can be unit tested against
// real webhook payloads, and so the inbound path (webhook, reconcile, import)
// and the outbound path share one vocabulary instead of two.
//
// The heart of it is `diffAgainstTask`: an inbound event whose mapped values
// already equal the task's is an empty diff, which is what makes the
// echo loop terminate (S3, S4.2).

import { pushingFields } from "./pushLease";
import { githubFields, linearFields, type NormalizedFields } from "./issueProviders/trackerFieldValues";

export type IssueProvider = "linear" | "github" | "kaneo";

/** A provider issue reduced to our vocabulary. Mirrors normalizedIssueValidator. */
export type NormalizedIssue = {
  provider: IssueProvider;
  id: string;
  identifier: string;
  url: string;
  number?: number;
  repo?: string;
  team_key?: string;
  team_id?: string;
  project_id?: string;
  /** The parent issue's provider id; undefined when the provider shows none. */
  parent_issue_id?: string;
  title: string;
  /** Always a string: "" is a cleared body, so a clear syncs like any edit. */
  description?: string;
  /** One of the six task status categories. */
  status: string;
  state_name?: string;
  /** Our priority word. Absent means the provider has no priority (GitHub). */
  priority?: string;
  assignee_id?: string;
  assignee_email?: string;
  assignee_login?: string;
  assignee_label?: string;
  delegate_id?: string;
  labels: string[];
  remote_updated_at: number;
  remote_created_at?: number;
  actor?: string;
  /** What the tracker says about the actor (lib/taskWakeAuthor): a bot or an integration, and their standing where it names one. */
  actor_bot?: boolean;
  actor_role?: string;
  /** The actor's account id and address where the delivery carries them (a Linear user's, a GitHub sender's id). */
  actor_id?: string;
  actor_email?: string;
  deleted?: boolean;
  /**
   * For a provider that stamps no update time (Kaneo): what the provider held
   * per synced field at this read, digested. The task keeps it as
   * `external.seen`, and the provider's diff applies a field only when its
   * value moved off the one last seen.
   */
  seen?: Record<string, string>;
  /**
   * The tracker's own fields (shared/contracts/trackerFields, S14), per field key: a value, null when the
   * payload carries it empty (cleared), absent when the payload does not carry it (kept as held).
   */
  fields?: NormalizedFields;
};

export type NormalizedComment = {
  provider: IssueProvider;
  id: string;
  issue_id: string;
  body: string;
  author?: string;
  author_email?: string;
  author_login?: string;
  /** What the tracker says about the author (lib/taskWakeAuthor). The account's id in the tracker. */
  author_id?: string;
  /** True: a bot or an integration. False: the tracker says a person wrote it. Absent: it does not say. */
  author_bot?: boolean;
  /** GitHub's author_association, or the tracker's own word for the author's standing in the workspace. */
  author_role?: string;
  url?: string;
  created_at: number;
  updated_at?: number;
  deleted?: boolean;
};

/** The fields a provider issue can move on a task. Order is the diff order. */
export const SYNCED_TASK_FIELDS = [
  "title",
  "description",
  "status",
  "priority",
  "assignee",
  "labels",
] as const;

export type SyncedTaskField = (typeof SYNCED_TASK_FIELDS)[number];

export type TaskDiff = {
  title?: string;
  description?: string;
  status?: string;
  priority?: string;
  /** A user id, or null when the provider unassigned the issue (clear ours). */
  assignee?: string | null;
  labels?: string[];
};

/* ---------------- Linear (S2) ---------------- */

/**
 * Linear state.type -> our category. A team state whose NAME reads like review
 * refines `started` into in_review — that is how Linear teams express the
 * review column, since Linear has no separate state type for it.
 */
export function linearStatusFor(stateType?: string, stateName?: string): string {
  switch (stateType) {
    case "triage":
    case "backlog":
      return "backlog";
    case "unstarted":
      return "open";
    case "started":
      return /review/i.test(stateName || "") ? "in_review" : "in_progress";
    case "completed":
      return "done";
    case "canceled":
    case "cancelled":
    // A team's "Duplicate" column reports its own type; it is closed without
    // being done, which is our dropped.
    case "duplicate":
      return "dropped";
    default:
      return "open";
  }
}

const LINEAR_PRIORITY_WORDS = ["none", "urgent", "high", "medium", "low"];

export function linearPriorityWord(priority: unknown): string | undefined {
  if (typeof priority !== "number" || !Number.isInteger(priority)) return undefined;
  return LINEAR_PRIORITY_WORDS[priority];
}

/** Our priority word -> Linear's 0..4. Unknown words fall back to none. */
export function linearPriorityFor(priority: string | undefined): number {
  const idx = LINEAR_PRIORITY_WORDS.indexOf(String(priority ?? "none"));
  return idx >= 0 ? idx : 0;
}

function labelNames(raw: any): string[] {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.nodes) ? raw.nodes : [];
  const names: string[] = [];
  for (const l of list) {
    const name = typeof l === "string" ? l : l?.name;
    if (typeof name === "string" && name) names.push(name);
  }
  return names;
}

function ts(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * A Linear webhook `data` object or a GraphQL issue node -> NormalizedIssue.
 * Both carry the same field names, which is why one function covers the
 * webhook path and the pull path.
 */
export function normalizeLinearIssue(
  data: any,
  opts: { deleted?: boolean; actor?: string; actor_bot?: boolean; actor_id?: string; actor_email?: string; now?: number } = {},
): NormalizedIssue {
  const now = opts.now ?? Date.now();
  const teamKey: string | undefined = data?.team?.key;
  const number: number | undefined = typeof data?.number === "number" ? data.number : undefined;
  const identifier: string =
    data?.identifier || (teamKey && number != null ? `${teamKey}-${number}` : String(data?.id ?? ""));
  const assignee = data?.assignee;
  return {
    provider: "linear",
    id: String(data?.id ?? ""),
    identifier,
    url: data?.url || "",
    number,
    team_key: teamKey,
    team_id: data?.team?.id,
    project_id: data?.project?.id,
    // A webhook carries `parentId`; a GraphQL node carries `parent { id }`.
    parent_issue_id: data?.parent?.id ?? data?.parentId ?? undefined,
    title: String(data?.title ?? ""),
    description: typeof data?.description === "string" ? data.description : "",
    status: linearStatusFor(data?.state?.type, data?.state?.name),
    state_name: data?.state?.name,
    priority: linearPriorityWord(data?.priority),
    assignee_id: assignee?.id ?? data?.assigneeId ?? undefined,
    assignee_email: assignee?.email,
    assignee_label: assignee?.name || assignee?.displayName || assignee?.email,
    delegate_id: data?.delegate?.id ?? data?.delegateId ?? undefined,
    labels: labelNames(data?.labels),
    remote_updated_at: ts(data?.updatedAt, now),
    remote_created_at: data?.createdAt ? ts(data.createdAt, now) : undefined,
    actor: opts.actor,
    actor_bot: opts.actor_bot,
    actor_id: opts.actor_id,
    actor_email: opts.actor_email,
    // Trashed and archived issues are gone from every Linear view; the
    // remove webhook says `trashed`, an archive arrives as an update carrying
    // `archivedAt`. Either is the issue leaving (S6).
    deleted: opts.deleted || !!data?.trashed || !!data?.archivedAt || undefined,
    fields: linearFields(data),
  };
}

/** Did a bot, an integration or someone outside the workspace write this Linear comment? */
export function linearCommentIsBot(data: any, actorType?: string): boolean {
  if (data?.botActor || data?.externalUser || !data?.user?.id) return true;
  return actorType != null && actorType.toLowerCase() !== "user";
}

export function normalizeLinearComment(
  data: any,
  opts: { issue_id?: string; deleted?: boolean; now?: number; actor_type?: string } = {},
): NormalizedComment {
  const now = opts.now ?? Date.now();
  const user = data?.user;
  return {
    provider: "linear",
    id: String(data?.id ?? ""),
    issue_id: String(data?.issue?.id ?? data?.issueId ?? opts.issue_id ?? ""),
    body: String(data?.body ?? ""),
    author: user?.name || user?.displayName || user?.email,
    author_email: user?.email,
    // A person of the workspace is a comment with a user, from no bot actor, no external user and no OAuth app or
    // integration behind the delivery (its `actor.type`, when the webhook named one). Anything else is not one.
    author_id: user?.id != null ? String(user.id) : undefined,
    author_bot: linearCommentIsBot(data, opts.actor_type),
    url: data?.url,
    created_at: ts(data?.createdAt, now),
    updated_at: data?.updatedAt ? ts(data.updatedAt, now) : undefined,
    deleted: opts.deleted || undefined,
  };
}

/* ---------------- GitHub (S2) ---------------- */

/** GitHub has one closed state and a reason; not_planned is our dropped. */
export function githubStatusFor(state?: string, stateReason?: string | null): string {
  if (state === "closed") return stateReason === "not_planned" ? "dropped" : "done";
  return "open";
}

/** Our category -> the GitHub issue state write. */
export function githubStateFor(category: string): { state: string; state_reason?: string } {
  if (category === "done") return { state: "closed", state_reason: "completed" };
  if (category === "dropped") return { state: "closed", state_reason: "not_planned" };
  return { state: "open", state_reason: "reopened" };
}

export function normalizeGithubIssue(
  issue: any,
  repoFullName: string,
  opts: { deleted?: boolean; actor?: string; actor_bot?: boolean; actor_role?: string; actor_id?: string; now?: number } = {},
): NormalizedIssue {
  const now = opts.now ?? Date.now();
  const assignee = issue?.assignees?.[0] ?? issue?.assignee ?? undefined;
  return {
    provider: "github",
    id: String(issue?.node_id ?? issue?.id ?? ""),
    identifier: `${repoFullName}#${issue?.number}`,
    url: issue?.html_url || "",
    number: typeof issue?.number === "number" ? issue.number : undefined,
    repo: repoFullName,
    title: String(issue?.title ?? ""),
    description: typeof issue?.body === "string" ? issue.body : "",
    status: githubStatusFor(issue?.state, issue?.state_reason),
    // GitHub has no priority field: leaving it absent means "never touch ours".
    priority: undefined,
    assignee_login: assignee?.login,
    assignee_label: assignee?.login,
    labels: labelNames(issue?.labels),
    // GitHub leaves `updated_at` as it was when an issue is deleted, and nothing follows a deletion.
    remote_updated_at: opts.deleted ? now : ts(issue?.updated_at, now),
    remote_created_at: issue?.created_at ? ts(issue.created_at, now) : undefined,
    actor: opts.actor,
    actor_bot: opts.actor_bot,
    actor_role: opts.actor_role,
    actor_id: opts.actor_id,
    deleted: opts.deleted || undefined,
    fields: githubFields(issue),
  };
}

/**
 * Who a GitHub delivery says made the change, as far as an issue payload tells: a bot, or not, and the standing of a
 * person. Only the author of an issue can edit it without write access, so a sender who is not its author holds a role
 * on the repository (`COLLABORATOR` stands for that), and the author's own standing is the association GitHub gives.
 */
export function githubActorStanding(payload: any): { actor_bot?: boolean; actor_role?: string; actor_id?: string } {
  const sender = payload?.sender;
  if (!sender?.login) return {};
  const isAuthor = !!payload?.issue?.user?.login && String(sender.login).toLowerCase() === String(payload.issue.user.login).toLowerCase();
  return {
    actor_bot: sender.type === "Bot" || String(sender.login).toLowerCase().endsWith("[bot]"),
    actor_role: isAuthor ? payload.issue.author_association : "COLLABORATOR",
    ...(sender.id != null ? { actor_id: String(sender.id) } : {}),
  };
}

export function normalizeGithubComment(
  comment: any,
  issueId: string,
  opts: { deleted?: boolean; now?: number } = {},
): NormalizedComment {
  const now = opts.now ?? Date.now();
  return {
    provider: "github",
    id: String(comment?.node_id ?? comment?.id ?? ""),
    issue_id: issueId,
    body: String(comment?.body ?? ""),
    author: comment?.user?.login,
    author_login: comment?.user?.login,
    // GitHub says all three: the account's id, its type, and the standing on the repository.
    author_id: comment?.user?.id != null ? String(comment.user.id) : undefined,
    author_bot: comment?.user ? comment.user.type === "Bot" || String(comment.user.login ?? "").toLowerCase().endsWith("[bot]") : undefined,
    author_role: typeof comment?.author_association === "string" ? comment.author_association : undefined,
    url: comment?.html_url,
    created_at: ts(comment?.created_at, now),
    updated_at: comment?.updated_at ? ts(comment.updated_at, now) : undefined,
    deleted: opts.deleted || undefined,
  };
}

/* ---------------- Conflict policy (S3) ---------------- */

function sameLabelSet(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = [...new Set(a ?? [])].sort();
  const right = [...new Set(b ?? [])].sort();
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

export type DiffableTask = {
  title?: string;
  description?: string;
  status?: string;
  priority?: string;
  assignee?: string;
  labels?: string[];
  external?: { field_ts?: Record<string, number>; assignee_label?: string; seen?: Record<string, string>; gone?: boolean };
};

/** Does the provider show anyone on the issue at all? */
export function issueHasAssignee(issue: NormalizedIssue): boolean {
  return !!(issue.assignee_email || issue.assignee_login || issue.assignee_label);
}

/**
 * The fields this inbound event may write, per S3.
 *
 * Two gates, both required. A field is in the diff only if the mapped provider
 * value DIFFERS from ours (equality is the echo guard that terminates the
 * loop), and only if the event is at least as new as our last local push of
 * that field (`field_ts`), so an event already in flight when we wrote cannot
 * clobber the write it crossed.
 *
 * `assignee` is resolved by the caller (mapping a provider user to one of ours
 * needs the db) and passed in; absent means "we could not map them", which is
 * not the same as "unassign" and so never lands in the diff. An unassign is
 * the provider going from someone (the `assignee_label` we recorded on the
 * last inbound) to nobody: that clears ours, as `null`, unless ours is an
 * agent seat — the provider never held that assignment, so it cannot take it
 * away.
 */
export function diffAgainstTask(
  task: DiffableTask,
  issue: NormalizedIssue,
  resolved: { assignee?: string } = {},
): TaskDiff {
  const fieldTs = task.external?.field_ts ?? {};
  const fresh = (field: SyncedTaskField) => issue.remote_updated_at >= (fieldTs[field] ?? 0);
  const out: TaskDiff = {};

  if (issue.title && issue.title !== task.title && fresh("title")) out.title = issue.title;

  if (
    issue.description !== undefined
    && issue.description !== (task.description ?? "")
    && fresh("description")
  ) {
    out.description = issue.description;
  }

  if (issue.status && issue.status !== task.status && fresh("status")) out.status = issue.status;

  if (issue.priority && issue.priority !== task.priority && fresh("priority")) {
    out.priority = issue.priority;
  }

  // Only a mapped provider user moves the assignee. An unmapped one is
  // recorded as external.assignee_label by the caller instead.
  if (resolved.assignee && resolved.assignee !== task.assignee && fresh("assignee")) {
    out.assignee = resolved.assignee;
  } else if (
    !issueHasAssignee(issue)
    && task.external?.assignee_label
    && task.assignee
    && !task.assignee.startsWith("agent:")
    && fresh("assignee")
  ) {
    out.assignee = null;
  }

  if (!sameLabelSet(issue.labels, task.labels) && fresh("labels")) out.labels = issue.labels;

  return out;
}

/**
 * What a GitHub event says of the issue is older than what the task holds: it came late, or beside the event that
 * followed it.
 */
export const overtakenIssue = (task: { external?: { remote_updated_at?: number } } | null, issue: NormalizedIssue): boolean =>
  issue.provider === "github" && issue.remote_updated_at < (task?.external?.remote_updated_at ?? 0);

/** GitHub says the same as the task holds, but later: worth keeping, or `overtakenIssue` would let an event between the two through. */
export const provenNewer = (task: { external?: { remote_updated_at?: number } }, issue: NormalizedIssue): boolean =>
  issue.provider === "github" && issue.remote_updated_at > (task.external?.remote_updated_at ?? 0);

/**
 * The feed kind (S8) a change deserves when no webhook action named one: a
 * reconcile pull or an import sees only the diff it applied. Empty diff, no
 * kind — a pull that moved nothing is not an event.
 */
export function kindFromDiff(diff: TaskDiff, created: boolean, status?: string): string | undefined {
  if (created) return "issue_opened";
  if (Object.keys(diff).length === 0) return undefined;
  if (diff.status !== undefined) {
    return status === "done" || status === "dropped" ? "issue_closed" : "issue_status";
  }
  if (diff.assignee !== undefined) return "issue_assigned";
  if (diff.labels !== undefined) return "issue_labeled";
  return "issue_edited";
}

/* ---------------- Reverse map for outbound (S5) ---------------- */

export type LinearWorkflowState = { id: string; name: string; type: string };

/**
 * The Linear workflow state to write for one of our categories.
 *
 * Runs the FORWARD map over the team's states and takes the first that lands
 * on the category, so the two directions can never disagree: a team state
 * named "In review" is in_review both ways. `statusName` is the team's custom
 * status name when the task carries one, and an exact name match wins over
 * position, which is what lets a team with two "started" states pick the right
 * one.
 */
export function linearStateFor(
  category: string,
  states: LinearWorkflowState[],
  statusName?: string,
): LinearWorkflowState | undefined {
  if (statusName) {
    const named = states.find((s) => s.name.toLowerCase() === statusName.toLowerCase());
    if (named) return named;
  }
  const mapped = states.find((s) => linearStatusFor(s.type, s.name) === category);
  if (mapped) return mapped;
  // in_review with no review-named state: any started state still beats nothing.
  if (category === "in_review") return states.find((s) => s.type === "started");
  if (category === "backlog") return states.find((s) => s.type === "triage" || s.type === "backlog");
  return undefined;
}

/**
 * What we last saw at the provider, per field, after this read, and each
 * field's read mark. A read only moves a field's record when it was allowed to
 * judge that field: one taken before our own push of the field
 * (`remote_updated_at` under `field_ts`) shows what the provider held before
 * the push, and recording it would let the next read mistake the pushed value
 * for a remote change. The read mark (`read_n`) counts the reads that changed a
 * field's record. Only reads move it, never a push's stamp, so a push can tell
 * whether a read came in between (see `stampSeen`).
 */
export function readAfter(issue: NormalizedIssue, prev?: any): { seen?: Record<string, string>; read_n?: Record<string, number> } {
  if (!issue.seen) return { seen: prev?.seen, read_n: prev?.read_n };
  const fieldTs: Record<string, number> = prev?.field_ts ?? {};
  const busy = pushingFields(prev);
  const judged = Object.entries(issue.seen).filter(([field]) => !busy.has(field) && issue.remote_updated_at >= (fieldTs[field] ?? 0));
  const moved = judged.filter(([field, value]) => prev?.seen?.[field] !== value).map(([field]) => [field, (prev?.read_n?.[field] ?? 0) + 1]);
  return { seen: { ...prev?.seen, ...Object.fromEntries(judged) }, read_n: { ...prev?.read_n, ...Object.fromEntries(moved) } };
}

/** What `external` says of a task the provider no longer holds where we hold it (Kaneo only, whose pushes check it). */
export const goneAfter = (issue: NormalizedIssue): { gone?: true } => (issue.provider === "kaneo" && issue.deleted ? { gone: true } : {});

/**
 * The round a pull of `source` counts as. A provider that spreads its comment
 * reads over turns (Kaneo) starts a source that never synced at 0, so every
 * continuation of one chain reads the same round and a pull finishing between
 * two of them cannot move the window.
 */
export const roundFor = (source: any): number | undefined => source.comment_round ?? (source.provider === "kaneo" ? 0 : undefined);

/**
 * The fields of `external` that say WHAT the provider holds, as opposed to
 * WHEN we last looked (`synced_at`, `remote_updated_at`). A pull that finds
 * the same issue again moves only the clocks, and a clock alone is not worth a
 * write: S3 says an inbound that changes nothing is a no-op, and a no-op that
 * still patched the row would bump `updated_at` on every reconcile and push
 * the task through the sync log for nothing.
 */
export function externalFacts(ext: any): string {
  if (!ext) return "";
  const { synced_at: _s, remote_updated_at: _r, field_ts: _f, read_n: _n, push_lease: _l, push_fields: _pf, push_queued: _q, seen, ...facts } = ext;
  // `seen` is a nested record, and the key list that sorts the rest would filter its keys out.
  return JSON.stringify(facts, Object.keys(facts).sort()) + JSON.stringify(seen ? Object.entries(seen).sort() : null);
}

/**
 * What a push's stamp records as seen at the provider: the pushed value of each
 * field no read has moved since the push began. `built` carries the read marks
 * as they stood then. A read that landed while the push was in flight was
 * fetched before the PATCH, and a record claiming the provider holds the pushed
 * value would hide that for good, so the field is left out and the next read
 * brings the provider's value home. A local edit moves no mark, so a newer edit
 * does not stop a push being recorded. Pushes of one task run one at a time
 * (lib/pushLease), so none is stamped out of order; a push that has lost its
 * lease to a later one records nothing. Without `built` every field is recorded.
 */
export function stampSeen(ext: any, args: { fields: string[]; seen?: Record<string, string>; built?: { marks: Record<string, number>; lease?: number } }) {
  const { seen, built } = args;
  if (!seen || (built?.lease !== undefined && ext.push_lease !== built.lease)) return {};
  const keep = Object.keys(seen).filter((f) => !built || (ext.read_n?.[f] ?? 0) === (built.marks[f] ?? 0));
  // What the holder has stamped is no longer in flight: only the fields it has yet to write stay guarded.
  const settled = built?.lease !== undefined && ext.push_fields ? { push_fields: ext.push_fields.filter((f: string) => !args.fields.includes(f)) } : {};
  return { seen: { ...ext.seen, ...Object.fromEntries(keep.map((f) => [f, seen[f]])) }, ...settled };
}
