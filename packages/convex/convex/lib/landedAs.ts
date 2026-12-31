// The changes that commits on main landed as (docs/architecture/changes.md CH13), whoever may read them: a caller judges
// each row. A landing is stored under its last commit, which is the one a deploy of all of it carries; the row's
// `landed_shas` names the rest.
import type { Doc } from "../_generated/dataModel";
import { normalizeRepository } from "./gitRefs";

/** One commit may have landed as a change in each of a few workspaces. */
const EACH = 5;

export async function changesLandedAs(ctx: { db: any }, repository: string | null | undefined, shas: ReadonlyArray<string>): Promise<Doc<"code_changes">[]> {
  const repo = repository ? normalizeRepository(repository) : null;
  if (!repo) return [];
  const rows: Doc<"code_changes">[][] = await Promise.all([...new Set(shas.map((s) => s.toLowerCase()))].map((sha) =>
    ctx.db.query("code_changes").withIndex("by_repository_landed", (q: any) => q.eq("repository", repo).eq("landed_sha", sha)).take(EACH)));
  return [...new Map(rows.flat().map((c) => [String(c._id), c])).values()];
}
