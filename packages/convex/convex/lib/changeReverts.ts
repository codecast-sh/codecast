// Whether a landed change is off the default branch again (docs/architecture/changes.md CH9). Every revert heard is kept
// (`commit_reverts`), and the answer is worked out from all of them, so it is the same whatever order they came in.
import type { Doc, Id } from "../_generated/dataModel";
import { landedShas } from "./changeGate";
import { changeMayFollow, type CodeChange } from "./codeChangeRead";

type Ctx = { db: any };
type Revert = Doc<"commit_reverts">;

const revertsOf = (ctx: Ctx, repository: string, sha: string): Promise<Revert[]> =>
  ctx.db.query("commit_reverts").withIndex("by_repository_reverts", (q: any) => q.eq("repository", repository).eq("reverts", sha)).collect();

const revertedBy = (ctx: Ctx, repository: string, sha: string): Promise<Revert[]> =>
  ctx.db.query("commit_reverts").withIndex("by_repository_sha", (q: any) => q.eq("repository", repository).eq("sha", sha)).collect();

/** The newest revert of a commit that still stands: no standing revert has reverted it in turn. */
async function standingRevert(ctx: Ctx, repository: string, sha: string, counts: (r: Revert) => Promise<boolean>, seen: ReadonlySet<string>): Promise<Revert | null> {
  for (const r of (await revertsOf(ctx, repository, sha)).sort((a, b) => b.at - a.at)) {
    if (seen.has(r.sha) || !(await counts(r))) continue;
    if (!(await standingRevert(ctx, repository, r.sha, counts, new Set([...seen, r.sha])))) return r;
  }
  return null;
}

/** Write whether a landed change is reverted now: one of its commits has a revert that stands. A revert told by a team it may not follow counts for nothing. Says whether that changed. */
export async function readReverted(ctx: Ctx, change: CodeChange): Promise<Partial<CodeChange> | null> {
  if (!change.landed_at || !change.repository) return null;
  const counts = async (r: Revert) => !r.team_id || (await changeMayFollow(ctx, change, { team_id: r.team_id }));
  let by: Revert | null = null;
  for (const sha of landedShas(change)) {
    const found = await standingRevert(ctx, change.repository, sha, counts, new Set([sha]));
    if (found && (!by || found.at > by.at)) by = found;
  }
  if (by?.sha === change.reverted_sha) return null;
  const patch = { reverted_at: by?.at, reverted_sha: by?.sha };
  await ctx.db.patch(change._id, { ...patch, updated_at: Date.now() });
  return patch;
}

/** Keep what a commit reverts, once, and name every commit that may stand or fall with it: those it reverts, those they reverted, and so on. */
export async function keepReverts(ctx: Ctx, revert: { repository: string; sha: string; at: number; team_id?: Id<"teams"> }, shas: ReadonlyArray<string>): Promise<string[]> {
  const { repository, sha, at, team_id } = revert;
  const kept = await revertedBy(ctx, repository, sha);
  for (const reverts of shas) if (!kept.some((r) => r.reverts === reverts && String(r.team_id ?? "") === String(team_id ?? ""))) await ctx.db.insert("commit_reverts", { repository, sha, reverts, at, ...(team_id ? { team_id } : {}) });
  const reached = new Set(shas);
  for (const s of reached) if (s !== sha) for (const r of await revertedBy(ctx, repository, s)) reached.add(r.reverts);
  return [...reached];
}
