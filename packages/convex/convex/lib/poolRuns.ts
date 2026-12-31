// Whether the CI pool still has a main run coming on commits before a red one (mainRed.ts waitsOnCandidates).
import type { Doc } from "../_generated/dataModel";

const mainLeases = async (ctx: any, workspace: string, repository: string, sha: string): Promise<Doc<"ci_leases">[]> =>
  (await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", repository).eq("sha", sha)).take(10))
    .filter((l: Doc<"ci_leases">) => l.workspace === workspace && l.event === "push");

/**
 * Whether any of `shas` has a push lease queued or running that the run on `red` does not answer for. That run stood in
 * for the queued commits from its own parent down to the `before` it diffed from (ciLeases widenBelow), which are only
 * marked superseded once it finishes, after its verdict: waiting on those would wait for runs that never come.
 */
export async function poolRunGoing(ctx: any, workspace: string, repository: string, red: string, shas: readonly string[]): Promise<boolean> {
  const covered = new Set<string>();
  for (const own of await mainLeases(ctx, workspace, repository, red)) {
    let sha = own.parent;
    for (let i = 0; sha && sha !== own.before && i < 100; i++) {
      covered.add(sha);
      sha = (await mainLeases(ctx, workspace, repository, sha)).find((l) => l.lane === own.lane)?.before;
    }
  }
  for (const sha of shas) {
    for (const l of await mainLeases(ctx, workspace, repository, sha)) {
      if (l.status === "running" || (l.status === "queued" && !covered.has(sha))) return true;
    }
  }
  return false;
}
