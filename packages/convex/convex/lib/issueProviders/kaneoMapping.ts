// Kaneo's words for our vocabulary (docs/architecture/issue-sync.md S13).
//
// Pure: no Convex, no network. A Kaneo task is a column slug (`status`), one of
// five priority words, an assignee user id and a title and description; it has
// no update time, no URL a client may be given (the base URL is a secret) and
// no labels we sync. What the board is made of, and what the mapping cannot
// say, is in the architecture doc.

import type { NormalizedComment, NormalizedIssue } from "../issueMapping";
import type { KaneoColumn } from "./kaneoApi";

/** A Kaneo column as the forward map needs it. */
export type ColumnInfo = Pick<KaneoColumn, "name" | "slug" | "isFinal">;

/**
 * A column's category. Kaneo lets a project name its columns anything, so the
 * final flag decides "done" and the rest is read from the slug or the name. A
 * column nothing matches is `open`, which is where a new task lands.
 */
export function kaneoCategoryFor(column: ColumnInfo): string {
  const words = `${column.slug} ${column.name}`.toLowerCase();
  if (/cancel|drop|won'?t|duplicate|abandon|reject/.test(words)) return "dropped";
  if (column.isFinal || /\b(done|complete|completed|closed|shipped|released|finished)\b/.test(words)) return "done";
  if (/review|\bqa\b|testing|verify/.test(words)) return "in_review";
  if (/progress|doing|\bwip\b|started|develop/.test(words)) return "in_progress";
  if (/backlog|icebox|triage|someday|ideas/.test(words)) return "backlog";
  return "open";
}

/**
 * A task's category from its status slug. `planned` and `archived` are not
 * columns: Kaneo keeps them as the two buckets beside the board. Planned work
 * has not started and archived work is closed without being finished.
 */
export function kaneoStatusFor(status: string | undefined, columns: readonly ColumnInfo[] = []): string {
  if (status === "archived") return "dropped";
  if (status === "planned") return "backlog";
  const column = columns.find((c) => c.slug === status);
  return column ? kaneoCategoryFor(column) : kaneoCategoryFor({ slug: String(status ?? ""), name: "", isFinal: false });
}

/**
 * The column a category writes to, by running the forward map over the
 * project's own columns, as Linear's does, so the two directions cannot
 * disagree. A category with no column of its own falls back to the nearest
 * one that exists (in review to in progress, backlog to open); a project with
 * no column for `dropped` has none to write, and the status is left alone.
 */
export function kaneoColumnFor(category: string, columns: readonly ColumnInfo[], statusName?: string): ColumnInfo | undefined {
  if (statusName) {
    const named = columns.find((c) => c.name.toLowerCase() === statusName.toLowerCase());
    if (named && kaneoCategoryFor(named) === category) return named;
  }
  const exact = columns.find((c) => kaneoCategoryFor(c) === category);
  if (exact) return exact;
  if (category === "in_review") return columns.find((c) => kaneoCategoryFor(c) === "in_progress");
  if (category === "backlog") return columns.find((c) => kaneoCategoryFor(c) === "open");
  if (category === "open") return columns.find((c) => kaneoCategoryFor(c) === "backlog");
  return undefined;
}

const PRIORITY_TO_OURS: Record<string, string> = {
  "no-priority": "none",
  low: "low",
  medium: "medium",
  high: "high",
  urgent: "urgent",
};

export function kaneoPriorityWord(priority: unknown): string | undefined {
  return typeof priority === "string" && Object.prototype.hasOwnProperty.call(PRIORITY_TO_OURS, priority) ? PRIORITY_TO_OURS[priority] : undefined;
}

/** Our priority word to Kaneo's. A word Kaneo has no name for is no priority. */
export function kaneoPriorityFor(priority: string | undefined): string {
  return Object.entries(PRIORITY_TO_OURS).find(([, ours]) => ours === priority)?.[0] ?? "no-priority";
}

function ts(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** What a task is read against: its project, the board's columns and who the members are. */
export type KaneoContext = {
  projectId: string;
  projectSlug?: string;
  workspaceId?: string;
  columns?: readonly ColumnInfo[];
  /** Kaneo user id to email, so an assignee can be matched to one of ours. */
  memberEmails?: ReadonlyMap<string, string>;
  /** The read's time: Kaneo stamps no update time on a task, so the moment we read it stands in. */
  now?: number;
  deleted?: boolean;
  actor?: string;
};

/**
 * A Kaneo task (a board row, or `GET /task/{id}`) as our issue.
 *
 * `remote_updated_at` is the time of the read, because Kaneo has no update
 * time to give: an event older than a push of ours is judged by when we read,
 * which is what the diff's freshness rule needs. `url` stays empty: it would
 * carry the base URL, a secret, to every client that reads the task.
 */
export function normalizeKaneoTask(raw: any, ctx: KaneoContext): NormalizedIssue {
  const now = ctx.now ?? Date.now();
  const number: number | undefined = typeof raw?.number === "number" ? raw.number : undefined;
  const id = String(raw?.id ?? "");
  const identifier = ctx.projectSlug && number != null ? `${ctx.projectSlug}-${number}` : id;
  const assigneeId: string | undefined = raw?.userId ?? raw?.assigneeId ?? undefined;
  const email = assigneeId ? ctx.memberEmails?.get(assigneeId) : undefined;
  const column = ctx.columns?.find((c) => c.slug === raw?.status);
  return {
    provider: "kaneo",
    id,
    identifier,
    url: "",
    number,
    team_key: ctx.projectSlug,
    team_id: ctx.workspaceId,
    project_id: raw?.projectId ?? ctx.projectId,
    title: String(raw?.title ?? ""),
    // A description over 64 KiB is left out of a list (`descriptionDeferred`):
    // absent here means "do not touch", never "cleared".
    description: raw?.descriptionDeferred ? undefined : typeof raw?.description === "string" ? raw.description : "",
    status: kaneoStatusFor(raw?.status, ctx.columns),
    state_name: column?.name ?? (typeof raw?.statusName === "string" ? raw.statusName : undefined),
    priority: kaneoPriorityWord(raw?.priority),
    assignee_id: assigneeId,
    assignee_email: email,
    assignee_label: raw?.assigneeName || email || undefined,
    // Labels are not synced: Kaneo's are workspace records attached by id, and
    // a list of names here would clear ours on every pull. The adapter's diff
    // leaves the field out.
    labels: [],
    remote_updated_at: now,
    remote_created_at: raw?.createdAt ? ts(raw.createdAt, now) : undefined,
    actor: ctx.actor,
    deleted: ctx.deleted || undefined,
  };
}

export function normalizeKaneoComment(raw: any, issueId: string, opts: { deleted?: boolean; now?: number } = {}): NormalizedComment {
  const now = opts.now ?? Date.now();
  return {
    provider: "kaneo",
    id: String(raw?.id ?? ""),
    issue_id: issueId,
    body: String(raw?.content ?? ""),
    author: raw?.user?.name ?? raw?.externalUserName ?? undefined,
    created_at: ts(raw?.createdAt, now),
    updated_at: raw?.updatedAt ? ts(raw.updatedAt, now) : undefined,
    deleted: opts.deleted || undefined,
  };
}
