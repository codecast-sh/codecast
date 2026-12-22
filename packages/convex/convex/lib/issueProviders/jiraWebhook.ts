// What a Jira webhook delivery does (docs/architecture/issue-sync.md S14).
//
// A delivery is a nudge, as it is for Kaneo. It names a source (the URL it came
// to), an event and an issue, and the issue is then read again from Jira through
// that source's own connection and applied through the one write path
// (issueSync.applyRemote), the same as a reconcile does. What lands is Jira's
// current state, never what the delivery claimed. The one thing taken from a
// delivery itself is which comment was deleted, since a read cannot say.
//
// An issue is gone only when Jira's own signed `jira:issue_deleted` says so and Jira, asked with our
// credential, still answers 404 for it. A 404 alone is not that: it is also what Jira says for an issue the
// account lost the right to see, or one behind a token Jira stopped honouring, and a task dropped on it would
// be dropped for a permission. Any other failure (a 429, a 5xx, a timeout, an answer that is no issue)
// changes nothing and is left to the 15 minute reconcile, which sees the same project. An issue that now
// sits in another project is gone from this one the way a deleted one is, and is never written to again.
//
// A delivery for an issue we hold nothing of waits once (`DEFER_MS`) before it is read: an issue that codecast
// made at Jira (and a status move right after it) is announced before its id has been linked to the task that
// made it, and a read in that window would import it as a second task.

import { internal } from "../../_generated/api";
import { scrubEndpoint } from "../issueEndpoint";
import type { NormalizedIssue } from "../issueMapping";
import * as api from "./jiraApi";
import { jiraAdapter, withComments } from "./jira";
import { JIRA_FIELDS, isRestrictedIssue, normalizeJiraComment, normalizeJiraIssue, scopedId, siteKey, siteOfId } from "./jiraMapping";
import type { ProviderConn } from "./types";

/** The events that can change something we sync. Others (worklogs, sprints) are skipped without a read. */
export const JIRA_EVENTS = new Set([
  "jira:issue_created",
  "jira:issue_updated",
  "jira:issue_deleted",
  "comment_created",
  "comment_updated",
  "comment_deleted",
]);

export type JiraDelivery = { source_id: string; event: string; issue_id: string; comment_id?: string; project?: string; deferred?: boolean };
type Held = { task_id: string; source_id?: string; issue: NormalizedIssue } | null;

/** How long a delivery for an issue we do not hold waits for the task that made it to be linked. */
export const DEFER_MS = 20_000;

export async function handleJiraDelivery(ctx: any, args: JiraDelivery): Promise<{ skipped?: string; applied?: boolean; error?: string }> {
  if (!JIRA_EVENTS.has(args.event)) return { skipped: "unhandled_event" };
  const refs = (internal as any).kaneoWebhooks;
  const source: any = await ctx.runQuery(refs.sourceForDelivery, { source_id: args.source_id, provider: "jira" });
  if (!source) return { skipped: "no_source" };
  if (source.status === "paused") return { skipped: "source_paused" };
  // The delivery names bare ids. They are this source's site's, whose name the source's own project id carries.
  const site = siteOfId(String(source.external_id));
  const issueId = scopedId(site, args.issue_id);
  const commentId = args.comment_id ? scopedId(site, args.comment_id) : undefined;

  let conn: ProviderConn | null = null;
  try {
    conn = await jiraAdapter.connect(ctx, { teamId: source.team_id, userId: source.user_id, repo: source.external_id });
    if (!conn) return { skipped: "no_connection" };
    if (siteKey(conn.endpoint?.base_url) !== site) throw new Error("This source belongs to another Jira site than the one connected: reconnect that site, or remove the source and import the project again");
    await ctx.runMutation(refs.heardFrom, { source_id: source._id });
    // A task held under another source is that source's, whatever the delivery says.
    const held: Held = await ctx.runQuery(refs.heldJiraIssue, { source_id: source._id, issue_id: issueId });
    if (held && held.source_id !== String(source._id)) return { skipped: "foreign_task" };
    // A delivery for an issue of another project, that we do not hold, is not this source's. (One we hold may have moved out of it.)
    if (!held && args.project !== undefined && scopedId(site, args.project) !== source.external_id) return { skipped: "other_project" };
    if (!held && !args.deferred && args.event !== "jira:issue_deleted") {
      await ctx.scheduler.runAfter(DEFER_MS, refs.onJiraDelivery, { ...args, deferred: true });
      return { skipped: "deferred" };
    }

    let raw: any = null;
    try {
      raw = await api.getIssue(conn, args.issue_id, JIRA_FIELDS);
    } catch (error) {
      if (!(error instanceof api.JiraApiError) || error.status !== 404) throw error;
    }
    if (raw !== null && (typeof raw !== "object" || typeof raw.id !== "string" || raw.id === "")) throw new Error("Jira did not answer with an issue, so it is left to the next reconcile");
    if (!raw) {
      if (!held) return { skipped: "no_task" };
      if (args.event !== "jira:issue_deleted") {
        // The issue cannot be read: deleted, or hidden from this account. Nothing says which, so the task stays and says so.
        await ctx.runMutation(internal.issueSync.stampPushed, { task_id: held.task_id, fields: [], error: `${held.issue.identifier}: Jira says this issue is not there for this account (404): the task was left as it is, check the account's access` });
        return { skipped: "unreadable" };
      }
      // A deletion Jira announced, and Jira still says 404 to an account that is signed in: the issue is gone.
      await api.myself(conn);
      return await gone(ctx, String(source._id), held);
    }
    // The issue sits in another project than the source's: it is gone from this one, as a deleted issue is.
    if (scopedId(site, raw.fields?.project?.id) !== source.external_id) {
      if (!held) return { skipped: "other_project" };
      // One that moved AND got a level keeps no content: that comes out before the task is marked gone.
      return await gone(ctx, String(source._id), held, isRestrictedIssue(raw.fields) ? normalizeJiraIssue(raw, { site: conn.endpoint?.base_url }).remote_updated_at : undefined);
    }

    const read = await withComments(conn, raw);
    // A comment that was deleted is absent from the read, so the delivery's own id says which one to take away.
    const comments = args.event === "comment_deleted" && commentId ? [normalizeJiraComment({ id: args.comment_id }, read.issue.id, { deleted: true })] : read.comments;
    // No event kind is passed: what the diff changed names it (issueMapping.kindFromDiff), so an echo of
    // our own push or a replayed delivery changes nothing and fires nothing.
    // A comment delivery applies the whole issue it read, as any other: an older read than the task holds brings nothing (the engine skips it).
    await ctx.runMutation(internal.issueSync.applyRemote, { source_id: source._id, issue: read.issue, comments });
    return { applied: true };
  } catch (error) {
    const message = scrubEndpoint(error instanceof Error ? error.message : String(error), conn?.endpoint, conn?.token ? [conn.token] : []);
    console.error(`jiraWebhook ${args.event} ${args.issue_id}: ${message}`);
    return { error: message };
  }
}

/** Apply the held task as gone, if it is still as it was when the delivery looked (the task may have been taken over meanwhile). `restrictedAt` is set when the issue that left also sits under a level. */
async function gone(ctx: any, sourceId: string, held: NonNullable<Held>, restrictedAt?: number): Promise<{ skipped?: string; applied?: boolean }> {
  const done: { applied?: true } = await ctx.runMutation((internal as any).kaneoWebhooks.markJiraGone, {
    source_id: sourceId, issue_id: held.issue.id, project_id: held.issue.project_id, ...(restrictedAt !== undefined ? { restricted_at: restrictedAt } : {}),
  });
  return done.applied ? { applied: true } : { skipped: "changed" };
}
