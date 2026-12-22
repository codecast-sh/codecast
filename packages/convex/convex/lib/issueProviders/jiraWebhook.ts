// What a Jira webhook delivery does (docs/architecture/issue-sync.md S14).
//
// A delivery is a nudge, as it is for Kaneo. It names a source (the URL it came
// to), an event and an issue, and the issue is then read again from Jira through
// that source's own connection and applied through the one write path
// (issueSync.applyRemote), the same as a reconcile does. What lands is Jira's
// current state, never what the delivery claimed. The one thing taken from a
// delivery itself is which comment was deleted, since a read cannot say.
//
// An issue is gone only when Jira answers 404 for it. Any other failure (a 429, a
// 5xx, a timeout, an answer that is no issue) changes nothing and is left to the
// 15 minute reconcile, which sees the same project.

import { internal } from "../../_generated/api";
import { scrubEndpoint } from "../issueEndpoint";
import type { NormalizedIssue } from "../issueMapping";
import * as api from "./jiraApi";
import { jiraAdapter, withComments } from "./jira";
import { JIRA_FIELDS, normalizeJiraComment } from "./jiraMapping";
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

export type JiraDelivery = { source_id: string; event: string; issue_id: string; comment_id?: string };
type Held = { source_id?: string; issue: NormalizedIssue } | null;

export async function handleJiraDelivery(ctx: any, args: JiraDelivery): Promise<{ skipped?: string; applied?: boolean; error?: string }> {
  if (!JIRA_EVENTS.has(args.event)) return { skipped: "unhandled_event" };
  const refs = (internal as any).kaneoWebhooks;
  const source: any = await ctx.runQuery(refs.sourceForDelivery, { source_id: args.source_id, provider: "jira" });
  if (!source) return { skipped: "no_source" };
  if (source.status === "paused") return { skipped: "source_paused" };

  let conn: ProviderConn | null = null;
  try {
    conn = await jiraAdapter.connect(ctx, { teamId: source.team_id, userId: source.user_id, repo: source.external_id });
    if (!conn) return { skipped: "no_connection" };
    await ctx.runMutation(refs.heardFrom, { source_id: source._id });
    // A task held under another source is that source's, whatever the delivery says.
    const held: Held = await ctx.runQuery(refs.heldJiraIssue, { issue_id: args.issue_id });
    if (held && held.source_id !== String(source._id)) return { skipped: "foreign_task" };

    // Only a 404 says the issue is gone: nothing is written before Jira has been asked.
    let raw: any = null;
    try {
      raw = await api.getIssue(conn, args.issue_id, JIRA_FIELDS);
    } catch (error) {
      if (!(error instanceof api.JiraApiError) || error.status !== 404) throw error;
    }
    if (raw !== null && (typeof raw !== "object" || typeof raw.id !== "string" || raw.id === "")) throw new Error("Jira did not answer with an issue, so it is left to the next reconcile");
    if (!raw) {
      if (!held) return { skipped: "no_task" };
      await ctx.runMutation(internal.issueSync.applyRemote, { source_id: source._id, issue: held.issue, comments: [] });
      return { applied: true };
    }
    // The signing secret binds a delivery to its source's project: another project's issue is not this source's.
    if (String(raw.fields?.project?.id ?? "") !== String(source.external_id)) return { skipped: "other_project" };

    const commented = args.event.startsWith("comment_");
    const read = await withComments(conn, raw);
    // A comment that was deleted is absent from the read, so the delivery's own id says which one to take away.
    const comments = args.event === "comment_deleted" && args.comment_id ? [normalizeJiraComment({ id: args.comment_id }, read.issue.id, { deleted: true })] : read.comments;
    // No event kind is passed: what the diff changed names it (issueMapping.kindFromDiff), so an echo of
    // our own push or a replayed delivery changes nothing and fires nothing.
    await ctx.runMutation(internal.issueSync.applyRemote, { source_id: source._id, issue: read.issue, comments, comment_only: commented || undefined });
    return { applied: true };
  } catch (error) {
    const message = scrubEndpoint(error instanceof Error ? error.message : String(error), conn?.endpoint, conn?.token ? [conn.token] : []);
    console.error(`jiraWebhook ${args.event} ${args.issue_id}: ${message}`);
    return { error: message };
  }
}
