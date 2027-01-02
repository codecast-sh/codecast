// What follows when a pull request ends, merged or closed. Its `closed` webhook says so, or a late `opened` that finds
// it has ended already: that close found no row to write to, so nothing here had heard of it.

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { recordExternalEvent } from "../externalEvents";
import { firePrTrigger } from "../prShepherd";
import { recordPRMergedActivity } from "../pull_requests";
import { noticeCaptainRevertMerged } from "./changeApprovalRows";
import { recordChangeLanded } from "./codeChangeLanded";
import { normalizeRepository, prUrl } from "./gitRefs";
import { mergeLandedAt, recordLanded, releaseHeld } from "./taskLanded";
import { tasksOnBranch } from "./unlandedChange";

type PR = Doc<"pull_requests">;
const kindOf = (pr: PR) => (pr.state === "merged" ? "pr_merged" : "pr_closed");

/** Whether this end was told already. A row alone does not say: a backfill stores a merged pull request and tells no one. */
export async function endWasHeard(ctx: any, pr: PR): Promise<boolean> {
  return !!(await ctx.db.query("external_events").withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", `${kindOf(pr)}:${pr._id}`)).first());
}

/**
 * Lands the tasks whose change a merge is, and lets go of those it only held. A squash's commit need not name the task,
 * so the merge itself does it; one into another branch lands nothing. Doing it again changes nothing.
 */
export async function landMerged(ctx: any, pr: PR, defaultBranch: string | undefined, head = pr.head_sha): Promise<void> {
  if (pr.state === "merged" && pr.base_ref && pr.base_ref === defaultBranch) {
    const now = Date.now();
    const ownAt = await mergeLandedAt(ctx, pr, head, now);
    await recordLanded(ctx, [...(pr.task_ids ?? []), ...(await tasksOnBranch(ctx, pr.head_ref, pr.repository))], { sha: pr.merge_commit_sha ?? pr.head_sha ?? "", at: now, repository: pr.repository, branch: pr.base_ref }, { branch: pr.head_ref, repository: pr.repository, pr_number: pr.number }, { ownOnly: true, landedAt: pr.merged_at ?? now, ownAt });
    if (pr.merge_commit_sha) await recordChangeLanded(ctx, { repository: pr.repository, sha: pr.merge_commit_sha, at: pr.merged_at ?? now, team_id: pr.team_id, pr_number: pr.number, branch: pr.head_repository && normalizeRepository(pr.head_repository) === normalizeRepository(pr.repository) ? pr.head_ref : null, into: pr.base_ref });
  }
  await releaseHeld(ctx, pr.task_ids ?? []);
}

/** `pr` is the row as it ended. Who merged it, and the head it had, are known only when its `closed` tells. */
export async function pullRequestEnded(
  ctx: any,
  pr: PR,
  end: { previousState: string; defaultBranch?: string; actor?: { actor_login?: string; actor_avatar_url?: string }; authorGithubId?: string | number; mergedBy?: string; head?: string },
): Promise<void> {
  const merged = pr.state === "merged";
  await recordExternalEvent(ctx, {
    source: "github",
    team_id: pr.team_id,
    repository: pr.repository,
    kind: kindOf(pr),
    ...end.actor,
    title: `${merged ? "Merged" : "Closed"} PR #${pr.number}: ${pr.title}`,
    url: prUrl(pr.repository, pr.number),
    sha: pr.head_sha,
    branch: pr.head_ref,
    pr_id: pr._id,
    pr_number: pr.number,
    conversation_id: pr.shepherd_conversation_id,
    task_ids: pr.task_ids,
    meta: { pr_state: pr.state, base_ref: pr.base_ref, head_ref: pr.head_ref },
    dedupe_key: `${kindOf(pr)}:${pr._id}`,
  });

  await recordPRMergedActivity(ctx, pr, end.previousState, pr.state, end.authorGithubId);
  // Own transactions: a change run that ended early goes live with this merge, and opted-in people's sessions leave the inbox (prSessionClear.ts).
  await ctx.scheduler.runAfter(0, (internal as any).prSessionClear.clearForClosedPr, { pr: pr._id });
  if (merged) await ctx.scheduler.runAfter(0, internal.deployCarries.recordOutsideMergeOnPr, { pr: pr._id, ...(end.mergedBy ? { by: end.mergedBy } : {}) });
  await landMerged(ctx, pr, end.defaultBranch, end.head);
  // A Release Captain's revert that touched what judges changes: an engineer hears it merged (changeApprovals.ts).
  if (merged) await noticeCaptainRevertMerged(ctx, pr);
  await firePrTrigger(ctx, kindOf(pr), pr);
}
