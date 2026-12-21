// Fetching a pull request's commits into its row, from an action. A leaf so
// githubApp.ts need not load githubWebhooks.ts.
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

/**
 * Read the commits of a pull request and store them on the row. A failure
 * here costs the commits tab, never the files, so it is logged and swallowed.
 */
export async function syncPRCommits(ctx: any, prId: Id<"pull_requests">, repository: string, prNumber: number, token: string, authorGithubId?: string): Promise<void> {
  try {
    const commits = await ctx.runAction(internal.githubApi.listPRCommits, {
      repository,
      pr_number: prNumber,
      github_access_token: token,
    });
    await ctx.runMutation(internal.pull_requests.updatePRCommits, { pr_id: prId, commits, ...(authorGithubId ? { author_github_id: authorGithubId } : {}) });
  } catch (error) {
    console.error(`Commits for ${repository}#${prNumber} failed:`, error);
  }
}
