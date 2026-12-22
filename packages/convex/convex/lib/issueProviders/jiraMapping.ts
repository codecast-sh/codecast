// What a Jira Cloud issue means for a task, and the other way round
// (docs/architecture/issue-sync.md S14). Pure: no Convex imports, no network.
//
//  - Status: Jira says where an issue is by its workflow status, and each status
//    sits in one of three categories (To Do, In Progress, Done). Those map to our
//    six, with the name and the resolution to tell the ones a category lumps
//    together (review inside In Progress, "Won't do" inside Done).
//  - Moving an issue is not a field write: Jira allows only the transitions its
//    workflow offers from where the issue is. `pickTransition` chooses among them
//    and says why when none will do. It never invents one.
//  - What a push writes comes back on the next read in Jira's own spelling (a
//    title on one line, a label with no spaces, Markdown rewritten as Markdown).
//    The `canonical*` functions give our value in that spelling, so the read
//    that echoes our push is recognised and changes nothing.

import type { NormalizedComment, NormalizedIssue } from "../issueMapping";
import { adfToMarkdown } from "./adfToMarkdown";
import { markdownToAdf } from "./markdownToAdf";

/** The fields a read asks Jira for, on a search and on one issue. */
export const JIRA_FIELDS = ["summary", "description", "status", "resolution", "assignee", "labels", "updated", "created", "project", "comment", "parent"] as const;

/** A summary may hold 255 characters. */
export const MAX_SUMMARY_CHARS = 255;

/* ---------------- Time ---------------- */

/** Jira writes `2026-12-22T09:19:35.000+0000`: an offset with no colon, which not every runtime reads. */
export function jiraTime(value: unknown, fallback: number): number {
  if (typeof value !== "string") return fallback;
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(at) ? at : fallback;
}

/* ---------------- Status ---------------- */

const DROPPED = /won'?t|will not|wont|cancel|reject|declin|duplicate|obsolete|invalid|abandon|not planned|can'?t reproduce|cannot reproduce/i;

/** A Jira status to one of our categories. `resolution` is the name Jira stamped when it closed the issue, when it did. */
export function jiraStatusFor(categoryKey: string | undefined, statusName: string | undefined, resolution?: string | null): string {
  const name = statusName ?? "";
  switch (categoryKey) {
    case "new":
      return /backlog|triage|icebox|ice box/i.test(name) ? "backlog" : "open";
    case "indeterminate":
      return /review/i.test(name) ? "in_review" : "in_progress";
    case "done":
      return DROPPED.test(name) || DROPPED.test(resolution ?? "") ? "dropped" : "done";
    default:
      // "No category": a status somebody never filed. It says nothing, so it is open.
      return "open";
  }
}

export type JiraTransition = {
  id: string;
  name?: string;
  isAvailable?: boolean;
  hasScreen?: boolean;
  to?: { id?: string; name?: string; statusCategory?: { key?: string } };
  fields?: Record<string, { required?: boolean; hasDefaultValue?: boolean; name?: string }>;
};

const CATEGORY_WORD: Record<string, string> = { backlog: "Backlog", open: "To Do", in_progress: "In Progress", in_review: "In Review", done: "Done", dropped: "Won't Do" };

/** A transition that asks for nothing the push could fill in: no screen field that is required and has no default. */
function plain(t: JiraTransition): boolean {
  return !Object.values(t.fields ?? {}).some((f) => f?.required && !f?.hasDefaultValue);
}

const targetCategory = (t: JiraTransition) => jiraStatusFor(t.to?.statusCategory?.key, t.to?.name);

export type TransitionChoice =
  | { transition: JiraTransition }
  | { same: true }
  | { why: string };

/**
 * The transition that moves an issue to our `wanted` category, or the reason
 * there is none. Chosen from what Jira offers from the issue's current status:
 *  - The status the task last held at Jira (`statusName`) wins when a transition leads to it.
 *  - Else a transition whose target maps to the wanted category, one that asks for no extra field first.
 *  - Review with no review status is In Progress, and Backlog with no backlog status is To Do, as on Linear.
 * Done and Won't Do never stand in for each other, since closing something as
 * done that a person meant to drop is a claim they did not make.
 * The note names the current status and what is offered, never more.
 */
export function pickTransition(
  transitions: JiraTransition[],
  wanted: string,
  current: { name?: string; categoryKey?: string; resolution?: string | null },
  statusName?: string,
): TransitionChoice {
  if (jiraStatusFor(current.categoryKey, current.name, current.resolution) === wanted) return { same: true };
  const offered = transitions.filter((t) => t.isAvailable !== false && !!t.to);
  const leadingTo = (category: string) => offered.filter((t) => targetCategory(t) === category);
  const fallbacks: Record<string, string[]> = { in_review: ["in_progress"], backlog: ["open"] };
  let candidates = leadingTo(wanted);
  for (const alt of fallbacks[wanted] ?? []) if (candidates.length === 0) candidates = leadingTo(alt);
  const usable = candidates.filter(plain);
  const named = statusName ? usable.find((t) => (t.to?.name ?? "").toLowerCase() === statusName.toLowerCase()) : undefined;
  const chosen = named ?? usable[0];
  if (chosen) return { transition: chosen };
  const names = offered.map((t) => `"${t.to?.name ?? t.name ?? t.id}"`).slice(0, 8).join(", ");
  const from = `"${current.name ?? "its status"}"`;
  if (candidates.length > 0) {
    const fields = [...new Set(candidates.flatMap((t) => Object.entries(t.fields ?? {}).filter(([, f]) => f?.required && !f?.hasDefaultValue).map(([id, f]) => f?.name ?? id)))].slice(0, 5).join(", ");
    return { why: `Jira asks for ${fields || "more fields"} to move this issue out of ${from}: set its status in Jira` };
  }
  return { why: `No transition from ${from} leads to a ${CATEGORY_WORD[wanted] ?? wanted} status${names ? ` (it offers ${names})` : ""}: the workflow does not allow it, so the issue was left as it is` };
}

/* ---------------- Echo: our value in Jira's spelling ---------------- */

/** A title as a summary holds it: on one line, within the limit. */
export const canonicalTitle = (title: string): string => title.replace(/\s*\n\s*/g, " ").trim().slice(0, MAX_SUMMARY_CHARS);

/** A label as Jira holds it: no spaces. */
export const canonicalLabel = (label: string): string => label.trim().replace(/\s+/g, "-");

export function canonicalLabels(labels: string[] | undefined): string[] {
  return [...new Set((labels ?? []).map(canonicalLabel).filter(Boolean))];
}

/** A description as one trip through Jira writes it back. */
export const canonicalDescription = (markdown: string): string => adfToMarkdown(markdownToAdf(markdown));

/* ---------------- Normalize ---------------- */

/** The site address a `self` link of Jira's own names, so the issue's page can be linked. */
function siteOf(self: unknown): string {
  try {
    const url = new URL(String(self));
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : "";
  } catch {
    return "";
  }
}

export type JiraNormalizeOpts = { deleted?: boolean; actor?: string; now?: number; site?: string };

export function normalizeJiraIssue(raw: any, opts: JiraNormalizeOpts = {}): NormalizedIssue {
  const now = opts.now ?? Date.now();
  const f = raw?.fields ?? {};
  const key = String(raw?.key ?? "");
  const site = opts.site || siteOf(raw?.self);
  const assignee = f.assignee ?? undefined;
  const status = f.status;
  const number = Number(/-(\d+)$/.exec(key)?.[1]);
  return {
    provider: "jira",
    id: String(raw?.id ?? ""),
    identifier: key || String(raw?.id ?? ""),
    url: site && key ? `${site}/browse/${encodeURIComponent(key)}` : "",
    number: Number.isFinite(number) ? number : undefined,
    team_key: typeof f.project?.key === "string" ? f.project.key : undefined,
    project_id: f.project?.id !== undefined ? String(f.project.id) : undefined,
    parent_issue_id: f.parent?.id !== undefined ? String(f.parent.id) : undefined,
    title: String(f.summary ?? ""),
    description: adfToMarkdown(f.description),
    status: jiraStatusFor(status?.statusCategory?.key, status?.name, f.resolution?.name),
    state_name: typeof status?.name === "string" ? status.name : undefined,
    // Jira's priority is a scheme of its own per site: it is left alone both ways.
    priority: undefined,
    assignee_id: assignee?.accountId,
    assignee_email: typeof assignee?.emailAddress === "string" && assignee.emailAddress ? assignee.emailAddress : undefined,
    assignee_label: assignee ? String(assignee.displayName ?? assignee.emailAddress ?? assignee.accountId ?? "") || undefined : undefined,
    labels: Array.isArray(f.labels) ? f.labels.filter((l: unknown): l is string => typeof l === "string" && l !== "") : [],
    remote_updated_at: jiraTime(f.updated, now),
    remote_created_at: f.created ? jiraTime(f.created, now) : undefined,
    actor: opts.actor,
    deleted: opts.deleted || undefined,
  };
}

export function normalizeJiraComment(raw: any, issueId: string, opts: { deleted?: boolean; now?: number } = {}): NormalizedComment {
  const now = opts.now ?? Date.now();
  const author = raw?.author;
  return {
    provider: "jira",
    id: String(raw?.id ?? ""),
    issue_id: issueId,
    body: adfToMarkdown(raw?.body),
    author: typeof author?.displayName === "string" ? author.displayName : undefined,
    author_email: typeof author?.emailAddress === "string" && author.emailAddress ? author.emailAddress : undefined,
    created_at: jiraTime(raw?.created, now),
    updated_at: raw?.updated ? jiraTime(raw.updated, now) : undefined,
    deleted: opts.deleted || undefined,
  };
}

/** The issue a held task stands for, marked as gone: what a deletion is applied as. */
export function goneJiraIssue(task: any): NormalizedIssue {
  const ext = task.external;
  return {
    provider: "jira",
    id: ext.id,
    identifier: ext.identifier,
    url: ext.url,
    number: ext.number,
    team_key: ext.team_key,
    project_id: ext.project_id,
    title: task.title,
    status: task.status,
    labels: task.labels ?? [],
    remote_updated_at: Date.now(),
    deleted: true,
  };
}
