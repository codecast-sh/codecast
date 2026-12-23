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

/** A short digest of a text (53 bits, cyrb53): the task keeps it of Jira's description, and it is compared only for equality. */
export function textHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/**
 * What `seen.labels` holds: a digest of each label, sorted. The record compares sets and never keeps the names, so a label of an
 * issue that is later restricted is nowhere in plain text (docs S14).
 */
export const labelsSeen = (labels: readonly string[]): string => [...new Set(labels.map(textHash))].sort().join(" ");
/** The digests `labelsSeen` wrote. */
export const digestsOfSeen = (seen: string | undefined): Set<string> => new Set((seen ?? "").split(" ").filter(Boolean));

/** The note a task carries when its issue could not be read: a good read of the issue takes it away. */
export const UNREADABLE_NOTE = "Jira says this issue is not there for this account";

/** The fields a read asks Jira for, on a search and on one issue. */
export const JIRA_FIELDS = ["summary", "description", "status", "resolution", "assignee", "labels", "updated", "created", "project", "comment", "security", "issuerestriction"] as const;

/** The fields a push to Jira sends: an edit of any other (a priority) is never sent, so it is never to be confirmed. */
export const JIRA_SENT: readonly string[] = ["title", "description", "labels", "assignee", "status"];
/** A summary may hold 255 characters. */
export const MAX_SUMMARY_CHARS = 255;

/* ---------------- Ids belong to a site ---------------- */

// Jira ids are unique per site, not across Jira: every Cloud site has a project 10000 and an issue 10001. The
// engine looks a task or a comment up by provider and id alone, so an id kept bare would let one team's
// source on one site overwrite another team's task from another. The site (host and port, lower case) is
// part of every project, issue and comment id we store (`acme.atlassian.net:10001`) and is taken off before
// any call to Jira or comparison with what Jira says. A site is told apart by its host, its port AND its path:
// a token with scopes reaches Jira through `https://api.atlassian.com/ex/jira/<cloudId>`, where every
// customer has the same host, and a proxy in front of a site may keep it under a path. The ids are cut at the
// last colon, and a Jira id is digits, so a key with colons (a port) or slashes (a path) is safe in them.

/** The site an address names: the host with its port, in lower case without a trailing dot, and the path with no trailing slash. */
export function siteKey(address: string | undefined): string {
  try {
    const url = new URL(String(address));
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return "";
    return `${host}${url.port ? `:${url.port}` : ""}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}

/**
 * The site's own address, which a person can open, from the address calls go to. A site reached under a path
 * (a gateway, a proxy) has none that we know: the page of an issue is not at `<gateway>/browse/KEY`, so
 * there is no link rather than a wrong one.
 */
export function browseBase(address: string | undefined): string {
  try {
    const url = new URL(String(address));
    return (url.protocol === "https:" || url.protocol === "http:") && url.pathname.replace(/\/+$/, "") === "" ? url.origin : "";
  } catch {
    return "";
  }
}

/** An id of a site's: the same id on another site is another id. Empty stays empty. */
export const scopedId = (site: string, id: unknown): string => (id === undefined || id === null || String(id) === "" ? "" : `${site}:${String(id)}`);

/** The site a scoped id names. */
export const siteOfId = (id: string): string => id.slice(0, Math.max(0, id.lastIndexOf(":")));

/** The id Jira knows, from one we stored. */
export const jiraIdOf = (id: string): string => id.slice(id.lastIndexOf(":") + 1);

/**
 * The id Jira knows, from one we stored, for a call to the connected site. An id of another site (the
 * connection was pointed elsewhere after the source was made) is refused, never sent to this one.
 */
export function bareId(site: string, id: string): string {
  if (!site || siteOfId(id) !== site || !/^\d{1,18}$/.test(jiraIdOf(id))) {
    throw new Error("This Jira item belongs to another site than the one connected: reconnect that site, or remove the source and import the project again");
  }
  return jiraIdOf(id);
}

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

/** What a status is usually called in each of our categories: a name that says it beats the first one listed. */
const NAME_HINT: Record<string, RegExp> = {
  backlog: /backlog|triage/i,
  open: /^(to ?do|open|reopened|new|ready)\b/i,
  in_progress: /progress|doing|develop|started|working/i,
  in_review: /review/i,
  done: /^(done|resolved|closed|complete|finished|released)\b/i,
  dropped: /won'?t|cancel|reject|declin|duplicate|obsolete/i,
};
/** A status that says work is stuck is never the first answer to "in progress". */
const STUCK = /block|hold|wait|pause|impediment|stuck/i;

/**
 * The transition that moves an issue to our `wanted` category, or the reason
 * there is none. Chosen from what Jira offers from the issue's current status:
 *  - The status the task last held at Jira (`statusName`) wins when a transition leads to it.
 *  - Else a transition whose target maps to the wanted category and is named like it, then any that is not a
 *    stuck status, and one that asks for no extra field first.
 *  - Review with no review status is In Progress, and Backlog with no backlog status is To Do, as on Linear.
 *    An issue that is already there is left where it is: a fallback never moves it on to something else.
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
  const now = jiraStatusFor(current.categoryKey, current.name, current.resolution);
  if (now === wanted) return { same: true };
  const offered = transitions.filter((t) => t.isAvailable !== false && !!t.to);
  const leadingTo = (category: string) => offered.filter((t) => targetCategory(t) === category);
  const fallbacks: Record<string, string[]> = { in_review: ["in_progress"], backlog: ["open"] };
  let candidates = leadingTo(wanted);
  if (candidates.length === 0) {
    for (const alt of fallbacks[wanted] ?? []) {
      if (now === alt) return { same: true };
      if (candidates.length === 0) candidates = leadingTo(alt);
    }
  }
  const usable = candidates.filter(plain);
  const chosenCategory = candidates[0] ? targetCategory(candidates[0]) : wanted;
  const named = statusName ? usable.find((t) => (t.to?.name ?? "").toLowerCase() === statusName.toLowerCase()) : undefined;
  const hinted = usable.find((t) => NAME_HINT[chosenCategory]?.test(t.to?.name ?? ""));
  const chosen = named ?? hinted ?? usable.find((t) => !STUCK.test(t.to?.name ?? "")) ?? usable[0];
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

/** The address calls to the site go to, from a `self` link of Jira's own (everything before `/rest/`). */
function siteOf(self: unknown): string {
  try {
    const url = new URL(String(self));
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    const rest = url.pathname.indexOf("/rest/");
    return url.origin + (rest >= 0 ? url.pathname.slice(0, rest) : "");
  } catch {
    return "";
  }
}

/**
 * What Jira holds of each field now, as a record to compare later (docs S14): a read leaves our value alone while Jira's is the one
 * we last saw, and our own push records what it wrote in the same form. A field the answer does not carry has no record.
 */
export function seenOf(f: any): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (typeof f.summary === "string") out.title = textHash(f.summary);
  if (f.description !== undefined) out.description = textHash(adfToMarkdown(f.description));
  // The id Jira gives a status, which a rename does not change. The create does not know it, so a task just made holds none.
  if (f.status?.id !== undefined) out.status = String(f.status.id);
  if (Array.isArray(f.labels)) out.labels = labelsSeen(f.labels.filter((l: unknown): l is string => typeof l === "string"));
  if (f.assignee !== undefined) out.assignee = f.assignee?.accountId ? String(f.assignee.accountId) : "";
  return Object.keys(out).length > 0 ? out : undefined;
}

export type JiraNormalizeOpts = { deleted?: boolean; actor?: string; now?: number; site?: string };

export function normalizeJiraIssue(raw: any, opts: JiraNormalizeOpts = {}): NormalizedIssue {
  const now = opts.now ?? Date.now();
  const f = raw?.fields ?? {};
  const key = String(raw?.key ?? "");
  const site = opts.site || siteOf(raw?.self);
  const host = siteKey(site);
  // An id with no site to say whose it is would be every site's: nothing is stored under one.
  if (!host) throw new Error("Jira did not say which site this issue is on");
  const assignee = f.assignee ?? undefined;
  const status = f.status;
  const number = Number(/-(\d+)$/.exec(key)?.[1]);
  return {
    provider: "jira",
    id: scopedId(host, raw?.id),
    identifier: key || String(raw?.id ?? ""),
    url: browseBase(site) && key ? `${browseBase(site)}/browse/${encodeURIComponent(key)}` : "",
    number: Number.isFinite(number) ? number : undefined,
    team_key: typeof f.project?.key === "string" ? f.project.key : undefined,
    project_id: f.project?.id !== undefined ? scopedId(host, f.project.id) : undefined,
    title: String(f.summary ?? ""),
    description: adfToMarkdown(f.description),
    seen: seenOf(f),
    // A security level hides the issue from some of the people who can see the project, and the team is those people and more.
    restricted: isRestrictedIssue(f) || undefined,
    clears_error: UNREADABLE_NOTE,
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

/**
 * An issue only some can see: under a security level, or (a team-managed project) limited to project roles by its padlock. Jira
 * returns the padlock as the field `issuerestriction`, `{ issuerestrictions: { projectrole: [...] }, shouldDisplay }`, empty when
 * there is none. That shape is not in Atlassian's published schema and has not been run against a site: any non-empty list counts.
 */
export const isRestrictedIssue = (fields: any): boolean => {
  if (fields?.security) return true;
  const limits = fields?.issuerestriction?.issuerestrictions;
  return !!limits && typeof limits === "object" && Object.values(limits).some((v) => Array.isArray(v) ? v.length > 0 : !!v);
};

/** A comment only some can see: limited to a role or group, or an internal note on a service project. It is not the team's. */
export const isRestrictedComment = (raw: any): boolean => !!raw?.visibility || raw?.jsdPublic === false;

/** `issueId` is the issue's scoped id: the comment is of the same site. */
export function normalizeJiraComment(raw: any, issueId: string, opts: { deleted?: boolean; now?: number } = {}): NormalizedComment {
  const now = opts.now ?? Date.now();
  const author = raw?.author;
  const site = siteOfId(issueId);
  if (!site) throw new Error("A Jira comment needs the issue it belongs to, with its site");
  return {
    provider: "jira",
    id: scopedId(site, raw?.id),
    issue_id: issueId,
    body: adfToMarkdown(raw?.body),
    author: typeof author?.displayName === "string" ? author.displayName : undefined,
    author_email: typeof author?.emailAddress === "string" && author.emailAddress ? author.emailAddress : undefined,
    created_at: jiraTime(raw?.created, now),
    updated_at: raw?.updated ? jiraTime(raw.updated, now) : undefined,
    deleted: opts.deleted || undefined,
    restricted: isRestrictedComment(raw) || undefined,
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
