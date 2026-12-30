// Storing one pull request GitHub described. A leaf so githubApp.ts stays small.
import type { MappedPull } from "../githubApi";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { syncPRCommits } from "./prCommitsSync";

/**
 * Store one pull request GitHub described (list entry or single read) for a
 * team, the way a webhook-born row ends up: the row itself, then for a newly
 * seen open one its file list and a merge-state read. The backfill and the
 * on-demand fetch share this so the two paths cannot drift.
 */
export async function ingestPull(
  ctx: { runMutation: any; runAction: any; scheduler: any },
  args: {
    teamId: Id<"teams">;
    repository: string;
    pull: MappedPull;
    token: string;
    withFiles: boolean;
    mergeStateDelayMs?: number;
  },
): Promise<{ pr_id: Id<"pull_requests">; created: boolean }> {
  const { teamId, repository, pull, token } = args;
  const result: { pr_id: Id<"pull_requests">; created: boolean } = await ctx.runMutation(
    internal.pull_requests.syncPRFromGitHub,
    {
      team_id: teamId,
      github_pr_id: pull.id,
      repository,
      number: pull.number,
      title: pull.title,
      body: pull.body,
      state: pull.merged_at ? "merged" : pull.state === "open" ? "open" : "closed",
      author_github_username: pull.author_login ?? "unknown",
      ...(pull.author_github_id ? { author_github_id: pull.author_github_id } : {}),
      app_served: true,
      author_avatar_url: pull.author_avatar_url,
      head_ref: pull.head_ref,
      ...(pull.head_repository ? { head_repository: pull.head_repository } : {}),
      ...(pull.default_branch ? { default_branch: pull.default_branch } : {}),
      base_ref: pull.base_ref,
      head_sha: pull.head_sha,
      base_sha: pull.base_sha,
      draft: pull.draft,
      requested_reviewers: pull.requested_reviewers,
      labels: pull.labels,
      assignees: pull.assignees,
      auto_merge: pull.auto_merge,
      created_at: pull.created_at ?? Date.now(),
      updated_at: pull.updated_at ?? Date.now(),
      merged_at: pull.merged_at ?? undefined,
      closed_at: pull.closed_at ?? undefined,
      ...(pull.merge_commit_sha ? { merge_commit_sha: pull.merge_commit_sha } : {}),
    },
  );
  if (pull.state !== "open" || !result.created) return result;
  if (args.withFiles) {
    try {
      const files = await ctx.runAction(internal.githubApi.getPRFiles, {
        repository,
        pr_number: pull.number,
        github_access_token: token,
      });
      await ctx.runMutation(internal.pull_requests.updatePRFiles, {
        pr_id: result.pr_id,
        files: files.files,
        additions: files.additions,
        deletions: files.deletions,
        changed_files: files.changed_files,
        commits_count: files.commits_count,
        base_ref: files.base_ref,
      });
    } catch (error) {
      console.error(`Files for ${repository}#${pull.number} failed:`, error);
    }
    await syncPRCommits(ctx, result.pr_id, repository, pull.number, token);
  }
  await ctx.scheduler.runAfter(args.mergeStateDelayMs ?? 0, internal.prShepherd.refreshMergeState, {
    pr_id: result.pr_id,
    attempt: 0,
  });
  return result;
}
