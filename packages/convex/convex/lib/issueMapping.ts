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

export type IssueProvider = "linear" | "github" | "kaneo" | "jira";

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
  deleted?: boolean;
  /**
   * For a provider that stamps no update time (Kaneo): what the provider held
   * per synced field at this read, digested. The task keeps it as
   * `external.seen`, and the provider's diff applies a field only when its
   * value moved off the one last seen.
   */
  seen?: Record<string, string>;
  /** The provider hides the issue from some of the people who can see its project (a Jira security level): its content is not imported. */
  restricted?: boolean;
  /** A last_error of the task that contains this text describes what this read disproves, so the read clears it. */
  clears_error?: string;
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
  url?: string;
  created_at: number;
  updated_at?: number;
  deleted?: boolean;
  /** Only some can see it at the provider (a role, a group, an internal note): it is not the team's, and one we hold is removed. */
  restricted?: boolean;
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
  opts: { deleted?: boolean; actor?: string; now?: number } = {},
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
    // Trashed and archived issues are gone from every Linear view; the
    // remove webhook says `trashed`, an archive arrives as an update carrying
    // `archivedAt`. Either is the issue leaving (S6).
    deleted: opts.deleted || !!data?.trashed || !!data?.archivedAt || undefined,
    fields: linearFields(data),
  };
}

export function normalizeLinearComment(
  data: any,
  opts: { issue_id?: string; deleted?: boolean; now?: number } = {},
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
  opts: { deleted?: boolean; actor?: string; now?: number } = {},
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
    deleted: opts.deleted || undefined,
    fields: githubFields(issue),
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
  external?: { field_ts?: Record<string, number>; pushed_over?: Record<string, { at: number; was: string }>; assignee_label?: string; seen?: Record<string, string>; gone?: boolean; gone_dropped?: boolean; restricted?: boolean; sent?: Record<string, string[]> };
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

/**
 * A read that brings nothing, a comment included. One fetched before the level was set (or at that same time) is older
 * news than what was taken out. And a Jira read older than the one the task holds (two fetches landing out of order):
 * the newer one saw the issue as it is, and what only the older one saw (a comment limited since) is not the team's.
 */
export function staleRead(task: { external?: { restricted?: boolean; restricted_at?: number; remote_updated_at?: number } } | null, issue: NormalizedIssue): boolean {
  const had = task?.external;
  if (!had || issue.deleted) return false;
  if (had.restricted && issue.remote_updated_at <= (had.restricted_at ?? 0)) return true;
  return issue.provider === "jira" && issue.remote_updated_at < (had.remote_updated_at ?? 0);
}

/** GitHub or Jira says the same as the task holds, but later: worth keeping, or an event between the two would pass for news. */
export const provenNewer = (task: { external?: { remote_updated_at?: number } }, issue: NormalizedIssue): boolean =>
  (issue.provider === "github" || issue.provider === "jira") && issue.remote_updated_at > (task.external?.remote_updated_at ?? 0);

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
export function readAfter(issue: NormalizedIssue, prev?: any): { seen?: Record<string, string>; read_n?: Record<string, number>; sent?: Record<string, string[]> } {
  if (!issue.seen) return { seen: prev?.seen, read_n: prev?.read_n, sent: prev?.sent };
  const fieldTs: Record<string, number> = prev?.field_ts ?? {};
  const busy = pushingFields(prev);
  // A field of Jira's that waits to be sent (S5) is not judged either: the record stays what we last read of it, so the push that carries it finds
  // a Jira that moved on since, and leaves it to the read (the usual rule gives Jira the win), instead of taking Jira's word for something we never saw.
  if (issue.provider === "jira") for (const field of prev?.held_fields ?? []) busy.add(field);
  const judged = Object.entries(issue.seen).filter(([field]) => !busy.has(field) && issue.remote_updated_at >= (fieldTs[field] ?? 0) && !overtaken(prev, issue, field));
  const moved = judged.filter(([field, value]) => prev?.seen?.[field] !== value).map(([field]) => [field, (prev?.read_n?.[field] ?? 0) + 1]);
  // The writes whose answer never came (`sent`): a read that shows one of them is the write landing, and those before it are history; a read
  // that shows something else than the record held is Jira moving on, and none of them can still land as the last word.
  const sent: Record<string, string[]> = { ...prev?.sent };
  for (const [field, value] of judged) {
    const at = sent[field]?.indexOf(value) ?? -1;
    if (at >= 0) sent[field] = sent[field].slice(at + 1);
    else if (value !== prev?.seen?.[field]) delete sent[field];
    if (sent[field]?.length === 0) delete sent[field];
  }
  return { seen: { ...prev?.seen, ...Object.fromEntries(judged) }, read_n: { ...prev?.read_n, ...Object.fromEntries(moved) }, ...(Object.keys(sent).length ? { sent } : {}) };
}

/** How many unanswered writes of one field are kept: enough for a few in a row, few enough that a coincidence stays a coincidence. */
export const SENT_KEPT = 4;
/** Whether `digest` is something this task wrote to the provider and never heard back of: a read of it is our own write, not an edit. */
export const wasSent = (ext: any, field: string, digest: string | undefined): boolean => digest !== undefined && !!ext?.sent?.[field]?.includes(digest);

/** What `external` says of a task the provider no longer holds where we hold it (Kaneo only, whose pushes check it). */
export const goneAfter = (issue: NormalizedIssue): { gone?: true } => ((issue.provider === "kaneo" || issue.provider === "jira") && issue.deleted ? { gone: true } : {});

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
  const { synced_at: _s, remote_updated_at: _r, clear_at: _c, field_ts: _f, pushed_over: _po, read_n: _n, push_lease: _l, push_fields: _pf, push_queued: _q, seen, ...facts } = ext;
  // `seen` is a nested record, and the key list that sorts the rest would filter its keys out.
  return JSON.stringify(facts, Object.keys(facts).sort()) + JSON.stringify(seen ? Object.entries(seen).sort() : null);
}

/**
 * A read fetched before a push ended that still shows the value the push replaced: it says nothing about the field. A push writes
 * its fields one after the other, so a read taken between two of them lands after the push is stamped and, being newer than the
 * time the push began, would put the old value back. A change made at the provider after the push ended is later than `at`.
 */
export function overtaken(ext: DiffableTask["external"], issue: NormalizedIssue, field: string): boolean {
  const over = ext?.pushed_over?.[field];
  return over !== undefined && issue.seen?.[field] === over.was && issue.remote_updated_at <= over.at;
}

/**
 * What a completed Jira push adds to `pushed_over`: per field it changed, the time it ended and the digest of the value it replaced
 * (what Jira held when the push looked). A field it did not send, or whose value the push
 * left as it was, adds nothing. The time of the push's own write is `field_ts`, which is its beginning, and `at` is its end.
 */
export function pushedOver(ext: any, args: { fields: string[]; unsent?: string[]; seen?: Record<string, string>; replaced?: Record<string, string> }, now: number): Record<string, { at: number; was: string }> | undefined {
  if (ext.provider !== "jira") return ext.pushed_over;
  const out = { ...(ext.pushed_over ?? {}) };
  for (const field of args.fields) {
    const was = args.replaced?.[field];
    if (!args.unsent?.includes(field) && was !== undefined && args.seen?.[field] !== undefined && args.seen[field] !== was) out[field] = { at: now, was };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * What a read of a provider with no per-field version may not apply (Kaneo and Jira). A field a push is writing or has
 * waiting shows a value in flight (lib/pushLease), and a field the provider still holds as we last saw it (`seen`, from a read
 * or from our own push) brings nothing new, so a local value that never reached it stays. A field the provider moved applies,
 * which makes the provider the winner when both sides changed one field since `seen`. A task with no record applies
 * whatever differs. `keep` names fields the caller applies whatever `seen` says.
 */
export function dropUnmoved<D extends TaskDiff>(diff: D, task: DiffableTask, issue: NormalizedIssue, keep: ReadonlySet<string> = new Set()): D {
  for (const field of pushingFields(task.external)) delete (diff as Record<string, unknown>)[field];
  for (const field of Object.keys(diff)) if (overtaken(task.external, issue, field)) delete (diff as Record<string, unknown>)[field];
  const seen = task.external?.seen;
  if ((!seen && !task.external?.sent) || !issue.seen) return diff;
  const out: Record<string, unknown> = { ...diff };
  const ours = task.external?.field_ts ?? {};
  for (const field of Object.keys(out)) {
    if (keep.has(field) || issue.seen[field] === undefined) continue;
    // The read that lifts a level is an ordinary first read: what we sent before the level (`sent` outlives it, to say whose text a write in flight left) is Jira's value now.
    const lifting = !!task.external?.restricted;
    if (issue.seen[field] === seen?.[field] || (!lifting && wasSent(task.external, field, issue.seen[field]))) delete out[field];
    // A field the record holds nothing of, that we have written or are about to (a status set at create, whose push was refused) or
    // that the create could not read back (the status a project starts its issues in, the assignee it gives them): this read only
    // records it. What it shows is how the provider was left, and the next read judges by it.
    else if (seen?.[field] === undefined && ours[field] !== undefined) delete out[field];
  }
  return out as D;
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
  // What the answer settled needs no memory of unanswered writes.
  const sent = ext.sent ? Object.fromEntries(Object.entries(ext.sent).filter(([f]) => !keep.includes(f))) : undefined;
  return { seen: { ...ext.seen, ...Object.fromEntries(keep.map((f) => [f, seen[f]])) }, ...settled, ...(ext.sent ? { sent: sent && Object.keys(sent).length ? sent : undefined } : {}) };
}
