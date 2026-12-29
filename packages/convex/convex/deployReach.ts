// How far a merged pull request or a commit on main has gone toward production
// (docs/architecture/deploys.md DP16): per deploy target the change touches,
// live, going out, failed, rolled back or waiting, read from the deploys the
// target recorded. The rule is contracts/deployReach; this reads its inputs.

import { v } from "convex/values";
import { query } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { canAccessPullRequest, workspaceGrantsAccess } from "./lib/access";
import { normalizeRepository } from "./lib/gitRefs";
import { withPrParts } from "./lib/prParts";
import { commitBySha, landingFiles, rowsOfSha } from "./lib/commitOnMain";
import { reachOf } from "./lib/deployReachRead";
import type { DeployReach } from "@codecast/shared/contracts/deployReach";

// The reading itself is a leaf (lib/deployReachRead); every importer keeps this path.
export { EARLY_SLACK_MS, placedWindow, placesIn, reachDeployOf, reachOf, reachTargets, type PlaceOf } from "./lib/deployReachRead";

const PR_REF = /^([^/\s#@]+\/[^/\s#@]+)#(\d+)$/;
const COMMIT_REF = /^([^/\s#@]+\/[^/\s#@]+)@([0-9a-f]{7,40})$/i;
/** A full sha alone: a run knows the commit it merged but not the repository's name, which the commit's own row carries. */
const BARE_SHA = /^[0-9a-f]{40}$/i;

/**
 * A merged pull request's (`owner/repo#N`) or a main commit's (`owner/repo@sha`) reach: null when it is not on main,
 * the repository declares no deploy targets the viewer can read, or the change touches none of them.
 */
export const get = query({
  args: { ref: v.string() },
  handler: async (ctx, args): Promise<(DeployReach & { _id: string; ref: string }) | null> => {
    const userId = await requireUserOrToken(ctx, undefined);
    const ref = args.ref.trim();
    const pr = PR_REF.exec(ref);
    if (pr) {
      const repository = normalizeRepository(pr[1]!);
      const row: Doc<"pull_requests"> | null = await ctx.db
        .query("pull_requests")
        .withIndex("by_repository_number", (q: any) => q.eq("repository", repository).eq("number", Number(pr[2])))
        .first();
      if (!row || row.state !== "merged" || !(await canAccessPullRequest(ctx, userId, row))) return null;
      const sha = row.merge_commit_sha ?? null;
      const canRead = (w: string) => workspaceGrantsAccess(ctx, userId, w);
      const commit = sha ? await commitBySha(ctx, `user:${userId}`, repository, sha) : null;
      const { files: prFiles } = await withPrParts(ctx, row, ["files"]);
      const files = prFiles?.length ? prFiles.map((f) => f.filename) : commit?.files?.map((f) => f.filename) ?? null;
      const reach = await reachOf(ctx, canRead, repository, { sha, main_at: commit?.main_at ?? null, merged_at: row.merged_at ?? null }, files);
      return reach ? { ...reach, _id: ref, ref } : null;
    }
    const c = COMMIT_REF.exec(ref);
    if (c) return commitReach(ctx, userId, ref, c[2]!, normalizeRepository(c[1]!));
    if (BARE_SHA.test(ref)) return commitReach(ctx, userId, ref, ref, null);
    return null;
  },
});

/** The reach of each of a few full shas (a team's landed runs, for their sessions' inbox cards): one subscription for all. */
export const many = query({
  args: { refs: v.array(v.string()) },
  handler: async (ctx, args): Promise<Array<DeployReach & { _id: string; ref: string }>> => {
    const userId = await requireUserOrToken(ctx, undefined);
    // The client asks for at most this many (LANDED_REACH_MAX); a longer ask is cut, and the rest read as unknown.
    const refs = [...new Set(args.refs.map((r) => r.trim()).filter((r) => BARE_SHA.test(r)))].slice(0, 25);
    const out = await Promise.all(refs.map((ref) => commitReach(ctx, userId, ref, ref, null)));
    return out.filter((r): r is DeployReach & { _id: string; ref: string } => !!r);
  },
});

/** A main commit's reach, by a sha prefix in a named repository, or by a full sha in whichever repository main ordered it. */
async function commitReach(ctx: any, userId: any, ref: string, sha: string, repository: string | null): Promise<(DeployReach & { _id: string; ref: string }) | null> {
  const canRead = (w: string) => workspaceGrantsAccess(ctx, userId, w);
  // The rows of the viewer's teams: main's order is each team's own, so the row that places the commit is one of theirs.
  const rows = (await rowsOfSha(ctx, `user:${userId}`, sha)).filter((r) => !repository || !r.repository || normalizeRepository(r.repository) === repository);
  // A commit main never ordered is on a branch: nothing deploys it. A full sha alone may sit on main in more than one
  // repository (a fork beside its upstream): each is tried in turn, through the rows of that repository only.
  const repos = repository ? [repository] : [...new Set(rows.filter((r) => r.main_at != null && r.repository).map((r) => normalizeRepository(r.repository!)))];
  for (const repo of repos) {
    const commit = rows.find((r) => r.main_at != null && (repository || (r.repository && normalizeRepository(r.repository) === repo)));
    if (!commit) continue;
    const reach = await reachOf(ctx, canRead, repo, { sha: commit.sha, main_at: commit.main_at!, merged_at: commit.main_at! }, await landingFiles(ctx, commit));
    if (reach) return { ...reach, _id: ref, ref };
  }
  return null;
}
