import type { Id } from "../_generated/dataModel";
import { runsForWorkspace } from "./accessKeys";
import { githubTokenFor } from "@codecast/shared/contracts/githubScopes";

/**
 * The token the automatic comment on a team's pull request goes out with, or why none does. It is posted under this
 * person's name, so only while they are on that team: a session found by its commits can be anyone's.
 */
export async function prCommentToken(ctx: { db: any }, teamId: Id<"teams"> | undefined, userId: Id<"users">): Promise<{ token: string; reason?: undefined } | { token?: undefined; reason: string }> {
  if (!(await runsForWorkspace(ctx, userId, `team:${teamId}`))) return { reason: "The session's owner is not on this pull request's team" };
  const user = await ctx.db.get(userId);
  const token = githubTokenFor(user, "repo");
  if (!user || !token) return { reason: "No GitHub access token available" };
  if (user.pr_auto_comment_enabled === false) return { reason: "Auto-commenting disabled in user settings" };
  return { token };
}
