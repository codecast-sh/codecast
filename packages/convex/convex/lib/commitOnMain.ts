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

/** A landing with more commits than this may touch any target: its files are not read. */
const LANDING_COMMITS_MAX = 60;
/** The trailer a run's landing leaves on the change's last commit, and only there (cli landBatch.ts). */
const endsLanding = (c: Doc<"commits">) => /^Codecast-Run: \S/m.test(c.message);

/**
 * The files the landing a commit ends put on main: its own, and when a run landed it, those of the change's earlier
 * commits too. They sit right under it, in the same push, above the last commit of the change stacked before it. A
 * commit that ends no landing answers for itself. Null when some commit's files are unknown. Read from the last commit
 * alone, ct-120098 was Live on 2026-12-30 with its fix in no cli release: its last commit only touched a test.
 */
export async function landingFiles(ctx: any, commit: Doc<"commits">): Promise<string[] | null> {
  if (!commit.files) return null;
  const files = new Set(commit.files.map((f) => f.filename));
  if (commit.main_at == null || !commit.main_push || !endsLanding(commit)) return [...files];
  // One at a time: a commit's row holds its patches.
  for (let at = commit.main_at, n = 1; ; n++) {
    const c: Doc<"commits"> | null = await ctx.db.query("commits").withIndex("by_repository_main", (q: any) => q.eq("repository", commit.repository).lt("main_at", at)).order("desc").first();
    if (!c || c.main_push !== commit.main_push || endsLanding(c)) return [...files];
    if (!c.files || n >= LANDING_COMMITS_MAX) return null;
    for (const f of c.files) files.add(f.filename);
    at = c.main_at!;
  }
}

export async function targetDeploys(ctx: any, workspace: string, target: string, take = 60): Promise<Doc<"deploys">[]> {
  return await ctx.db
    .query("deploys")
    .withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", workspace).eq("target", target))
    .order("desc")
    .take(take);
}
