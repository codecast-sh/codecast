// The one definition of "the sessions a repo link can move", read a page at a time (session-projects.md SP7).
// The review's count and the move itself both walk it (`scanPage`), so what the person is shown is what moves,
// and one page reads only the rows of the target's own index range:
//   - a repo: the person's sessions whose stored remote is one spelling of the repo key (by_user_git_remote_url,
//     one exact spelling at a time). Conversations store the remote as the daemon sent it, never the key, so the
//     spellings are found by stepping from one distinct value to the next (one row read each, SCAN_JUMPS a page).
//   - a folder with no remote: the person's sessions whose git_root, then whose project_path, is the path
//     (by_user_git_root, by_user_project_path). The daemon stamps git_root from `git rev-parse --show-toplevel`
//     (an absolute real path), and a session outside a repo keeps its cwd as the agent reported it, so a link
//     matches the exact path the sessions carry, which is what the link control offers.
// A person's other sessions are never read.
import type { Id } from "../_generated/dataModel";
import { normalizeGitRemote } from "@codecast/shared/contracts/gitRemote";
import { repoLinkTargetKey, repoLinkTargetOf, type RepoLinkTarget } from "@codecast/shared/contracts/projectRepoLink";
import { unplaced } from "./repoLinkPlacement";

export { unplaced };

/** Rows of the target's range one page reads. */
export const SCAN_ROWS = 100;
/** Distinct stored remote spellings one page may step over looking for the repo's own. */
export const SCAN_JUMPS = 200;
/** A review's count stops here and says "N+". */
export const COUNT_CAP = 1000;


/** Whether the move takes this stored session for a link's target key. */
export function movable(c: any, key: string): boolean {
  if (!unplaced(c)) return false;
  const t = repoLinkTargetOf({ git_remote_url: c.git_remote_url, git_root: c.git_root, project_path: c.project_path, owner_device_id: c.owner_device_id });
  return !!t && repoLinkTargetKey(t) === key;
}

/** Where a scan stands, as the text a scheduled page is handed. r: every spelling up to it is read. s: the spelling being
 *  read, c: its pagination cursor. ph: a folder's index (git_root, then project_path). */
type Pos = { r?: string; s?: string; c?: string | null; ph?: "g" | "p" };
const encode = (p: Pos): string => JSON.stringify(p);
const decode = (text: string | null | undefined): Pos => {
  try {
    const p = text ? JSON.parse(text) : {};
    return p && typeof p === "object" ? p : {};
  } catch {
    return {};
  }
};

/** One page of a target's range: the sessions on it the move would take, how many rows the page read, and where the next
 *  page starts (null when the range is spent). One paginated read at most, as a mutation allows. */
export async function scanPage(
  ctx: { db: any },
  userId: Id<"users">,
  target: RepoLinkTarget,
  position: string | null,
): Promise<{ rows: any[]; read: number; next: string | null }> {
  const key = repoLinkTargetKey(target);
  const pos = decode(position);
  if (target.kind === "folder") {
    const ph = pos.ph ?? "g";
    const query = ph === "g"
      ? ctx.db.query("conversations").withIndex("by_user_git_root", (q: any) => q.eq("user_id", userId).eq("git_root", target.path))
      : ctx.db.query("conversations").withIndex("by_user_project_path", (q: any) => q.eq("user_id", userId).eq("project_path", target.path));
    const page = await query.paginate({ numItems: SCAN_ROWS, cursor: pos.c ?? null });
    // A session with a git_root is the folder of that root alone: the project_path pass leaves it to the first.
    const rows = page.page.filter((c: any) => (ph === "g" || !c.git_root) && movable(c, key));
    return { rows, read: page.page.length, next: !page.isDone ? encode({ ph, c: page.continueCursor }) : ph === "g" ? encode({ ph: "p" }) : null };
  }
  let spelling = pos.s;
  let after = pos.r ?? "";
  let jumps = 0;
  while (spelling === undefined) {
    const row = await ctx.db.query("conversations").withIndex("by_user_git_remote_url", (q: any) => q.eq("user_id", userId).gt("git_remote_url", after)).first();
    if (!row) return { rows: [], read: jumps, next: null };
    jumps++;
    after = row.git_remote_url;
    if (normalizeGitRemote(after) === target.repo_key) spelling = after;
    else if (jumps >= SCAN_JUMPS) return { rows: [], read: jumps, next: encode({ r: after }) };
  }
  const page = await ctx.db.query("conversations").withIndex("by_user_git_remote_url", (q: any) => q.eq("user_id", userId).eq("git_remote_url", spelling)).paginate({ numItems: SCAN_ROWS, cursor: pos.c ?? null });
  return {
    rows: page.page.filter((c: any) => movable(c, key)),
    read: jumps + page.page.length,
    next: page.isDone ? encode({ r: spelling }) : encode({ r: after, s: spelling, c: page.continueCursor }),
  };
}
