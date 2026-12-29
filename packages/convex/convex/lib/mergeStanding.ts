// What GitHub says about merging a pull request now, for the identity a merge acts as, and which of its answers a
// merge may go ahead on. Shared by the person's merge (prCli.merge) and codecast's own (changeApprovals.mergeAsApp).

import { internal } from "../_generated/api";

export type MergeStanding = { id: string; merge_state: string; can_bypass: boolean; head_sha: string | null };

// GitHub's merge states that branch protection holds: required reviews or
// checks unmet (BLOCKED), or a branch that must be up to date and is not
// (BEHIND). Only these can be bypassed; conflicts and drafts cannot.
export const HELD_BY_PROTECTION = new Set(["BLOCKED", "BEHIND"]);

// The states with nothing required left unmet. GitHub lets an app on a ruleset's bypass list merge past the rest
// without a word, so under the app's token anything else, a state GitHub has not worked out yet included, is refused.
const FREE_TO_MERGE = new Set(["CLEAN", "UNSTABLE", "HAS_HOOKS"]);

/** Why GitHub is holding a pull request, and whether this identity may skip it. */
export function heldMessage(pr: { repository: string; number: number }, mergeState: string, canBypass: boolean, as: string): string {
  const why = mergeState === "BEHIND"
    ? "its branch must be up to date with the base first"
    : "required reviews or checks have not passed";
  return `Branch protection holds ${pr.repository}#${pr.number}: ${why}. ` + (canBypass
    ? `${as} may bypass it: cast pr merge --admin, or Bypass protection and merge on the pull request page.`
    : `It cannot be bypassed as ${as}.`);
}

/** Why the app may not merge in this state, or null when nothing required is left unmet. */
export function appMergeRefusal(pr: { repository: string; number: number }, mergeState: string): string | null {
  if (FREE_TO_MERGE.has(mergeState)) return null;
  if (HELD_BY_PROTECTION.has(mergeState)) return heldMessage(pr, mergeState, false, "the codecast app");
  if (mergeState === "UNKNOWN") return `GitHub has not worked out yet whether ${pr.repository}#${pr.number} may merge: try again in a moment.`;
  return `${pr.repository}#${pr.number} cannot merge now: GitHub calls it ${mergeState.toLowerCase()}.`;
}

/** Skipping branch protection is a person's own right on GitHub, so the app never has it, even where the rules let it. */
export async function mergeStandingFor(ctx: { runAction: any }, pr: { repository: string; number: number }, token: string, asApp: boolean): Promise<MergeStanding> {
  const access: MergeStanding = await ctx.runAction(internal.githubApi.pullRequestMergeability, { repository: pr.repository, pr_number: pr.number, github_access_token: token });
  return { ...access, can_bypass: access.can_bypass && !asApp };
}
