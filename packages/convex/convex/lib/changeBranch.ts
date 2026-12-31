// Which branch names are a code change's key (docs/architecture/changes.md CH7). The default branch never is: everyone's
// work is on it.
import { parseWorkspaceKey } from "./accessKeys";
import { normalizeRepository } from "./gitRefs";

/** What a default branch is called where nothing says, and the name git gives none. */
const USUAL_DEFAULTS: readonly string[] = ["main", "master", "HEAD"];

const branchName = (branch: string | null | undefined) => branch?.trim().replace(/^refs\/heads\//, "") || null;

/** The branch a run was on: the one it reported, else the one its merge came from, which is all a line's older run says. */
export const branchOfRun = (run: { branch?: string; merge?: { branch: string } }): string | null => branchName(run.branch) ?? branchName(run.merge?.branch);

/** The repository a run's code is in: the one it said, else its pull request's or its landing's. */
export function repositoryOfRun(run: { repository?: string; landing?: { repository: string }; pr?: { repository: string } }): string | null {
  const said = run.repository ?? run.pr?.repository ?? run.landing?.repository;
  return said ? normalizeRepository(said) : null;
}

/** Its branch as a change keeps it: null for none, and for a default branch. */
export function branchKey(branch: string | null | undefined, defaults: ReadonlySet<string>): string | null {
  const name = branchName(branch);
  return name && !defaults.has(name) ? name : null;
}

/** A pull request's head branch as a change keeps it: `owner:branch` for a fork's, null while nobody said whose it is. */
export function pullBranch(pull: { repository: string; head_ref?: string; head_repository?: string }, defaults: ReadonlySet<string>): string | null {
  const from = pull.head_repository ? normalizeRepository(pull.head_repository) : null;
  if (!from) return null;
  if (from === normalizeRepository(pull.repository)) return branchKey(pull.head_ref, defaults);
  const name = branchName(pull.head_ref);
  return name ? `${from.split("/")[0]}:${name}` : null;
}

/** Whether a run on `reported` is on a change's branch. A run on a fork's branch says its bare name. */
export const onBranch = (own: string, reported: string): boolean => own === reported || own.slice(own.indexOf(":") + 1) === reported;

/**
 * The names a repository's default branch may go by: the usual ones, what the caller or GitHub says, and what the
 * workspace's own checkouts published. Another workspace's checkout is not asked: it could name anyone's branch.
 */
export async function defaultBranchesOf(ctx: { db: any }, at: { repository?: string; workspace: string | null }, said?: string | null): Promise<ReadonlySet<string>> {
  const names = new Set(USUAL_DEFAULTS);
  const add = (name: string | null | undefined) => { const n = branchName(name); if (n) names.add(n); };
  add(said);
  const repository = at.repository ? normalizeRepository(at.repository) : null;
  const ws = at.workspace ? parseWorkspaceKey(at.workspace) : null;
  if (!repository || !ws) return names;
  const sources: Array<{ repository: string; default_branch?: string }> = ws.type === "team"
    ? await ctx.db.query("repo_sources").withIndex("by_team_repository", (q: any) => q.eq("team_id", ws.teamId).eq("repository", repository)).take(50)
    : await ctx.db.query("repo_sources").withIndex("by_user_root", (q: any) => q.eq("user_id", ws.userId)).take(200);
  for (const s of sources) if (s.repository === repository) add(s.default_branch);
  return names;
}
