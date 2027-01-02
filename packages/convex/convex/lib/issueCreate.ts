// What a task made here still has to send once its issue exists (issue-sync.md S5): the fields the create could not set, and the
// ones a person edited while it ran. Plain functions, no Convex function of their own.

import type { NormalizedIssue } from "./issueMapping";

/** The fields a push after the create may carry. */
const PUSHABLE = ["title", "description", "labels", "status"] as const;

/**
 * The fields to push once the issue is linked: those the create left for a push (`then`), and those the task holds differently from
 * the issue just made, which a person edited between the create's read of the task and the link. Without them the first read of
 * the issue would bring its values back over the edit.
 */
export function pushedAfterCreate(adapter: { diff(task: any, issue: NormalizedIssue, resolved: { assignee?: string }): Record<string, unknown> }, task: any, issue: NormalizedIssue, then: readonly string[]): string[] {
  const edited = adapter.diff({ ...task, external: undefined }, issue, { assignee: task.assignee });
  return [...new Set([...then, ...PUSHABLE.filter((f) => edited[f] !== undefined)])];
}

/**
 * `field_ts` of a task just linked: the time of the link for each field pushed after it. A Jira task has its status and its assignee
 * stamped too, whatever the create sent: the issue starts in Jira's first status and with the project's default assignee, which no read
 * has recorded when the create could not read them back (`known` names the fields it could). Such a field is stamped at the earliest
 * time, so that the first read of the issue records what Jira holds, whenever it was made, and moves nothing; a field the create did
 * read (or is about to push) is stamped at the link, so a read that comes before the first push of a status edit (one a rate limit
 * refused) leaves that edit alone.
 */
export function linkedFieldTs(provider: string, later: readonly string[], now: number, known: readonly string[] = []): Record<string, number> | undefined {
  const unread = provider === "jira" ? ["status", "assignee"].filter((f) => !later.includes(f) && !known.includes(f)) : [];
  const fields = [...new Set([...(provider === "jira" ? ["status", "assignee"] : []), ...later])];
  return fields.length > 0 ? Object.fromEntries(fields.map((f) => [f, unread.includes(f) ? 1 : now])) : undefined;
}
