/** GitHub reads repos.ts makes through the team's App installation. */
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { getInstallationToken } from "./githubAppToken";

/**
 * Minted only once the caller has decided it needs GitHub. Every read-through
 * here checks what it already has first, so a cache hit costs no token call.
 */
export async function installationToken(ctx: any, access: any): Promise<string> {
  const tokenResult = await getInstallationToken(ctx, {
    installation_id: access.installation_id,
  });
  return tokenResult.token;
}

/** A commit's diff from GitHub, written onto its row. Throws when the row is gone or GitHub has no such commit. */
export async function fetchCommitFromGitHub(
  ctx: any,
  repository: string,
  sha: string,
  access: { team_id: Id<"teams">; installation_id?: number },
): Promise<void> {
  const state = await ctx.runQuery(internal.commits.commitFilesState, { repository, sha });
  if (!state) throw new Error(`${sha.slice(0, 7)} is not a commit of ${repository} this workspace knows`);
  if (state.has_files) return;
  const data = await ctx.runAction(internal.githubApi.getCommit, {
    repository,
    sha,
    github_access_token: await installationToken(ctx, access),
  });
  await ctx.runMutation(internal.commits.applyCommitFiles, {
    commit_id: state.commit_id,
    files: data.files,
    additions: data.additions,
    deletions: data.deletions,
    author_login: data.author_login,
    author_avatar_url: data.author_avatar_url,
    repository: state.needs_repository ? repository : undefined,
  });
}
