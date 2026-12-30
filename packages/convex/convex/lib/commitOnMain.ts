// A commit's row by its sha, and a deploy target's newest deploys. A leaf: deployTargetsState.ts re-exports both, and what
// only needs to know where a commit stands does not load the deploy modules.
import type { Doc } from "../_generated/dataModel";

export async function commitBySha(ctx: any, repository: string, sha: string): Promise<Doc<"commits"> | null> {
  const s = sha.toLowerCase();
  if (s.length === 40) {
    const rows: Doc<"commits">[] = await ctx.db.query("commits").withIndex("by_sha", (q: any) => q.eq("sha", s)).take(10);
    return rows.find((c) => c.repository === repository) ?? null;
  }
  // A short sha (a source's marker names a release by its first 9 characters): the commit it is a prefix of.
  if (!/^[0-9a-f]{7,39}$/.test(s)) return null;
  const rows: Doc<"commits">[] = await ctx.db.query("commits").withIndex("by_sha", (q: any) => q.gte("sha", s).lt("sha", `${s}~`)).take(20);
  const mine = rows.filter((c) => c.repository === repository && c.sha.startsWith(s));
  return mine.find((c) => c.main_at != null) ?? mine[0] ?? null;
}

export async function targetDeploys(ctx: any, workspace: string, target: string, take = 60): Promise<Doc<"deploys">[]> {
  return await ctx.db
    .query("deploys")
    .withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", workspace).eq("target", target))
    .order("desc")
    .take(take);
}
