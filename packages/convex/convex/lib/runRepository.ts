// Which repositories a run may speak for. A run's own report names the repository and the pull request or commit it
// lands, and codecast's app then acts there on it (the approval status, the merge recorded on the run), so the account
// behind the run must work on that repository: whose installation it is, or a member of the team it serves.
import type { Doc, Id } from "../_generated/dataModel";
import { normalizeRepository } from "@codecast/shared/contracts";
import { repositoryOwner } from "./gitRefs";
import { isTeamMember } from "./access";
import { installationOwner, routingTeamForInstallation } from "./repoTeam";

/** Whether `userId` works on `repository`. True where codecast's app is not installed: it acts on nothing there. */
export async function worksOnRepository(ctx: { db: any }, userId: Id<"users"> | undefined, repository: string): Promise<boolean> {
  const repo = normalizeRepository(repository);
  const rows: Doc<"github_app_installations">[] = await ctx.db
    .query("github_app_installations")
    .withIndex("by_account_login", (q: any) => q.eq("account_login", repositoryOwner(repo)))
    .collect();
  if (!rows.length) return true;
  if (!userId) return false;
  for (const row of rows) {
    if (String(installationOwner(row)) === String(userId)) return true;
    const team = row.team_id ?? (await routingTeamForInstallation(ctx, row, repo));
    if (team && (await isTeamMember(ctx as any, userId, team))) return true;
  }
  return false;
}

/** The newest run behind a pull request whose account works on its repository, or null. */
export async function runBehindPullRequest(ctx: { db: any }, repository: string, prNumber: number): Promise<Doc<"workflow_runs"> | null> {
  const repo = normalizeRepository(repository);
  const runs: Doc<"workflow_runs">[] = await ctx.db
    .query("workflow_runs")
    .withIndex("by_pr", (q: any) => q.eq("pr.repository", repo).eq("pr.number", prNumber))
    .order("desc")
    .take(20);
  for (const run of runs) if (await worksOnRepository(ctx, run.user_id, repo)) return run;
  return null;
}
