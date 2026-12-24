// The token a webhook (or the shepherd) reads a team's pull request with: the
// team's GitHub App installation, and nothing else. A teammate's personal token
// is never a stand-in for it, so a pull request nobody started cannot make
// calls as someone who never asked. When the App cannot serve, the pull request
// row says why (github_app_access) and its page shows the install prompt.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { isRevokedGithubToken } from "./githubRest";

export type PrAppAccess = "none" | "failing";

type ActionCtx = { runQuery: (ref: any, args: any) => Promise<any>; runMutation: (ref: any, args: any) => Promise<any>; runAction: (ref: any, args: any) => Promise<any> };

type Installation = { installation_id: number };
const installationOfTeam = (ctx: ActionCtx, repository: string, team_id: Id<"teams">): Promise<Installation | null> =>
  ctx.runQuery(internal.githubApp.getInstallationForRepoInTeam, { repository, team_id });
const mint = async (ctx: ActionCtx, { installation_id }: Installation): Promise<string> =>
  (await ctx.runAction(internal.githubApp.getInstallationToken, { installation_id })).token;

/** The same token for a pull request that has no row yet. Null when the team has no installation; a failed mint throws. */
export async function installationTokenForNewPR(ctx: ActionCtx, repository: string, teamId: Id<"teams">): Promise<string | null> {
  const installation = await installationOfTeam(ctx, repository, teamId);
  return installation ? await mint(ctx, installation) : null;
}

/** An installation token for the pull request's repository, or null with the reason recorded on the row. `current` is the row's present state: the write is skipped when it already says so. */
export async function installationTokenForPR(
  ctx: ActionCtx,
  pr: { _id: Id<"pull_requests">; repository: string; team_id: Id<"teams">; github_app_access?: PrAppAccess },
  current: PrAppAccess | undefined = pr.github_app_access,
): Promise<string | null> {
  const record = async (state: PrAppAccess | undefined) => {
    if (state === current) return;
    // The note is for the page: failing to write it must not cost the read it describes.
    try {
      await ctx.runMutation(internal.pull_requests.setGithubAppAccess, { pr_id: pr._id, state });
    } catch (error) {
      console.error("Failed to record GitHub App access:", error);
    }
  };
  const installation = await installationOfTeam(ctx, pr.repository, pr.team_id);
  if (!installation) {
    await record("none");
    return null;
  }
  try {
    const token = await mint(ctx, installation);
    await record(undefined);
    return token;
  } catch (error) {
    console.error("Failed to get installation token:", error);
    await record("failing");
    return null;
  }
}

/** A mirror's token, and the person it belongs to when it is their own (an installation token has no owner). */
export type MirrorAuth = { token: string; personal_user_id?: Id<"users"> };

/**
 * The token a comment mirror acts with: the team's installation, else the comment author's own GitHub token. Another
 * member's token is never a stand-in, and neither is the pull request author's fallback (a read-only convenience).
 */
export async function mirrorTokenFor(ctx: ActionCtx, prId: Id<"pull_requests">, authorUserId: Id<"users"> | undefined): Promise<MirrorAuth | null> {
  const app: string | null = await ctx.runAction(internal.prShepherd.tokenForPR, { pr_id: prId });
  if (app) return { token: app };
  if (!authorUserId) return null;
  const person: { github_token: string | null } | null = await ctx.runQuery(internal.reviews.reviewerFor, { user_id: authorUserId, pull_request_id: prId });
  return person?.github_token ? { token: person.github_token, personal_user_id: authorUserId } : null;
}

/** GitHub answered a mirror's call with an error: when that says a person's own token was revoked, forget it, as githubApi does. An installation token is never forgotten. */
export async function forgetRevokedMirrorToken(ctx: ActionCtx, auth: MirrorAuth, status: number, body: string): Promise<void> {
  if (!auth.personal_user_id || !isRevokedGithubToken(new Error(`GitHub API error: ${status} ${body}`))) return;
  await ctx.runMutation(internal.githubApi.forgetRevokedGithubToken, { user_id: auth.personal_user_id, token: auth.token });
}
