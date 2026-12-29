import { v } from "convex/values";
import { action, internalMutation, type ActionCtx } from "./functions";
import { api, internal } from "./_generated/api";
import { patchPullRequest } from "./prShepherd";
import { getPullRequest } from "./lib/prParts";
import type { Id } from "./_generated/dataModel";
import { prCheckValidator, prCommitValidator } from "./lib/prPartValidators";
import { tokenForPR } from "./lib/prAppAccess";
import { setAside, type HeldChecks } from "./lib/checkEntries";

export const apply = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    head_sha: v.optional(v.string()),
    started_at: v.number(),
    commits: v.optional(v.array(prCommitValidator)),
    checks: v.optional(v.array(prCheckValidator)),
  },
  handler: async (ctx, args): Promise<boolean> => {
    const pr = await getPullRequest(ctx, args.pr_id, ["checks", "heads"]);
    if (!pr || pr.head_sha !== args.head_sha) return false;
    const patch: Record<string, unknown> = {};
    if (args.commits) {
      patch.commits = args.commits;
      patch.commits_count = args.commits.length === 250 ? Math.max(pr.commits_count ?? 0, 250) : args.commits.length;
    }
    if (args.checks) {
      // What was read is the head's. A check of a commit still to come waits for it.
      const aside = setAside(pr as HeldChecks, pr.checks ?? []);
      if (aside.length) patch.checks_aside = aside;
      const recent = (pr.checks ?? []).filter((check) => check.updated_at >= args.started_at && (!check.sha || check.sha === args.head_sha));
      patch.checks = [
        ...args.checks.filter((check) => !recent.some((entry) =>
          (!!entry.external_id && entry.external_id === check.external_id) || (entry.name === check.name && entry.suite_id === check.suite_id),
        )).map((check) => {
          const previous = pr.checks?.find((entry) => entry.external_id === check.external_id);
          return { ...check, event: previous?.event ?? check.event, ...(args.head_sha ? { sha: args.head_sha } : {}) };
        }),
        ...recent,
      ];
    }
    await patchPullRequest(ctx, args.pr_id, patch);
    return true;
  },
});

/** Any viewer can press refresh, so the read runs as the team's installation or as that viewer's own token. Never the pull request author's. */
async function tokenForViewer(ctx: ActionCtx, prId: Id<"pull_requests">): Promise<string | null> {
  const app: string | null = await tokenForPR(ctx, prId);
  if (app) return app;
  const viewer: Id<"users"> | null = await ctx.runQuery(internal.reviews.callerId, {});
  if (!viewer) return null;
  const person: { github_token: string | null } | null = await ctx.runQuery(internal.reviews.reviewerFor, { user_id: viewer, pull_request_id: prId });
  return person?.github_token ?? null;
}

export const refresh = action({
  args: { pr_id: v.id("pull_requests"), section: v.union(v.literal("commits"), v.literal("checks")) },
  handler: async (ctx, args): Promise<void> => {
    const pr = await ctx.runQuery(api.pull_requests.webGet, { id: args.pr_id });
    if (!pr) throw new Error("Pull request not found or access denied.");
    const token = await tokenForViewer(ctx, args.pr_id);
    if (!token) throw new Error("Install the codecast GitHub app for this repository, or connect GitHub in Settings > Accounts, to load pull request details.");
    const started_at = Date.now();
    const request = { repository: pr.repository, github_access_token: token };
    let details;
    if (args.section === "commits") {
      const commits = await ctx.runAction(internal.githubApi.listPRCommits, { ...request, pr_number: pr.number });
      details = { commits };
    } else {
      const sha = pr.head_sha ?? (await ctx.runAction(internal.githubApi.getPull, { ...request, number: pr.number }))?.head_sha;
      if (!sha) throw new Error("GitHub has not returned the pull request's head commit. Try again.");
      details = { checks: await ctx.runAction(internal.githubApi.listPRChecks, { ...request, sha }) };
    }
    const applied = await ctx.runMutation(internal.prDetails.apply, {
      pr_id: args.pr_id, head_sha: pr.head_sha, started_at, ...details,
    });
    if (!applied) throw new Error("The pull request changed while loading. Try again.");
  },
});
