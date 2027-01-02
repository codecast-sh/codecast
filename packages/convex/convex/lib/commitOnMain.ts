// A commit's row by its sha and main's order, as one workspace has them, and a deploy target's newest deploys. A leaf:
// deployTargetsState.ts re-exports these, and what only needs to know where a commit stands does not load the deploy modules.
import type { Doc } from "../_generated/dataModel";
import { parseWorkspaceKey } from "./accessKeys";
import { PAGE_BYTES, commitRowsOfTeams, rowsWithin, shaStarts, teamIdsOfPerson } from "./commitRows";

/**
 * The teams whose commit rows are a workspace's: its own, or for a personal workspace every team the person is in. The
 * same commit stands once per team, and a repository's name alone proves nothing about who may read its rows, so every
 * lookup names a workspace.
 */
export async function commitTeamsOf(ctx: any, workspace: string): Promise<Set<string>> {
  const ws = parseWorkspaceKey(workspace);
  if (!ws) return new Set();
  if (ws.type === "team") return new Set([String(ws.teamId)]);
  return new Set(await teamIdsOfPerson(ctx, ws.userId));
}

/**
 * The workspace's commits on a repository's main past `after`, up to and with `upTo` when named, in `order`. Each of its
 * teams is read on its own index, so what others file under the repository's name is not read at all, and the teams
 * share `rows` and PAGE_BYTES. `cut`: there was more than that. What is returned then has no gap in it: it ends where
 * the first team that ran out ended.
 */
export async function workspaceMain(ctx: any, workspace: string, repository: string, range: { after: number; upTo?: number | null; order: "asc" | "desc"; rows: number }): Promise<{ commits: Doc<"commits">[]; cut: boolean }> {
  const teams = [...(await commitTeamsOf(ctx, workspace))];
  const past = (a: number, b: number) => (range.order === "asc" ? a - b : b - a);
  const read: Doc<"commits">[] = [];
  let end: number | null = null;
  for (const team of teams) {
    const room = { rows: range.rows + 1, bytes: Math.ceil(PAGE_BYTES / teams.length) };
    const rows: Doc<"commits">[] = await rowsWithin(
      ctx.db
        .query("commits")
        .withIndex("by_team_repository_main", (q: any) => {
          const r = q.eq("team_id", team).eq("repository", repository).gt("main_at", range.after);
          return range.upTo != null ? r.lte("main_at", range.upTo) : r;
        })
        .order(range.order),
      room,
    );
    const last = rows.at(-1)?.main_at;
    if (last != null && (room.rows <= 0 || room.bytes <= 0) && (end == null || past(last, end) < 0)) end = last;
    read.push(...rows);
  }
  const whole = read.sort((a, b) => past(a.main_at!, b.main_at!)).filter((c) => end == null || past(c.main_at!, end) <= 0);
  return { commits: whole.slice(0, range.rows), cut: end != null || whole.length > range.rows };
}

/** A full sha, or a short one that names one commit in practice (a source's marker names a release by its first 9 characters). */
export const isSha = (s: string) => s.length === 40 || /^[0-9a-f]{7,39}$/.test(s);

/** The workspace's rows of a full or short sha. Other teams' rows of the same commit are never read. */
export async function rowsOfSha(ctx: any, workspace: string, sha: string): Promise<Doc<"commits">[]> {
  const s = sha.toLowerCase();
  return isSha(s) ? await commitRowsOfTeams(ctx, [...(await commitTeamsOf(ctx, workspace))], shaStarts(s)) : [];
}

export async function commitBySha(ctx: any, workspace: string, repository: string, sha: string): Promise<Doc<"commits"> | null> {
  const mine = (await rowsOfSha(ctx, workspace, sha)).filter((c) => c.repository === repository);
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
  // One at a time: a commit's row holds its patches. Only its own team's rows: another team's may stand in the same place.
  for (let at = commit.main_at, n = 1; ; n++) {
    const c: Doc<"commits"> | null = await ctx.db.query("commits").withIndex("by_team_repository_main", (q: any) => q.eq("team_id", commit.team_id).eq("repository", commit.repository).lt("main_at", at)).order("desc").first();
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
