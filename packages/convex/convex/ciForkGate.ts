// Whether the CI pool may run a fork's pull request head (shared/contracts/ciQueue.ts forkHeadRefusal). A pool host runs
// what it claims, so a fork's head runs only when GitHub says, as its delivery arrives, that the pull request's author
// and whoever sent the delivery both have write access: they can already run code here by pushing a branch. An answer
// that is missing or an error refuses. A refused head gets an error status naming what to do, never silence: with no
// status a reader of the pull request's checks would find nothing failing.

import { v } from "convex/values";
import { internalAction } from "./functions";
import { internal } from "./_generated/api";
import { forkHeadRefusal, type RepoPermission } from "@codecast/shared/contracts/ciQueue";
import { GITHUB, rest } from "./lib/githubRest";
import { getInstallationToken } from "./lib/githubAppToken";
import { fit, sendStatus, statusContext } from "./ciStatus";

/** GitHub's word on one login's access, or null when it gave none (an error, a login it does not know, another person's answer). */
async function permissionOf(token: string, repository: string, login: string | null): Promise<RepoPermission> {
  if (!login) return null;
  try {
    const { json } = await rest(`${GITHUB}/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`, token);
    if (String(json?.user?.login ?? "").toLowerCase() !== login.toLowerCase()) return null;
    return ["admin", "write", "read", "none"].includes(json.permission) ? json.permission : null;
  } catch (err) {
    console.warn(`ci fork gate: ${repository} permission of ${login}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export const decide = internalAction({
  args: {
    team_id: v.id("teams"), repository: v.string(), installation_id: v.number(), name: v.optional(v.string()),
    action: v.string(), pr: v.number(), sha: v.string(), landing: v.string(),
    head_owner: v.union(v.string(), v.null()), author: v.union(v.string(), v.null()), sender: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args): Promise<{ queued: number; refused?: string }> => {
    const token: string | null = await getInstallationToken(ctx, { installation_id: args.installation_id }).then((t) => t.token, () => null);
    const [authorPermission, senderPermission] = token
      ? await Promise.all([permissionOf(token, args.repository, args.author), permissionOf(token, args.repository, args.sender)])
      : [null, null];
    const refused = forkHeadRefusal({ action: args.action, headOwner: args.head_owner, author: args.author, authorPermission, senderPermission });
    if (!refused) return { queued: await ctx.runMutation(internal.ciLeases.enqueueFork, { team_id: args.team_id, repository: args.repository, sha: args.sha, landing: args.landing, pr: args.pr }) };
    // A sha the pool already took (this head before the pull request was closed) keeps the status its run gave it.
    const known: boolean = await ctx.runQuery(internal.ciLeases.hasLandingLease, { team_id: args.team_id, repository: args.repository, sha: args.sha });
    if (args.name && !known) {
      await sendStatus(ctx, args.installation_id, args.repository, args.sha, {
        state: "error", context: statusContext(args.name, "landing"),
        description: fit(`Not run, from a fork: ${refused}. A maintainer has to bring this branch into the repository.`),
      });
    }
    return { queued: 0, refused };
  },
});
