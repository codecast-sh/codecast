import type { DiskDir } from "./utils";

/** A folder on this machine that Sharing does not list yet; a worktree's
 *  row stands for the checkout it was made from, naming the worktrees. */
export type NotListedRow = { name: string; path: string; repo: boolean; worktrees: string[] };

/**
 * The daemon's folders, folded for Sharing. A linked worktree folds into the
 * checkout it was made from: syncing the checkout already covers it
 * (syncScope), so it is never a row of its own. When that checkout is listed,
 * `worktreeHits` names the worktrees that matched so the listed row can answer
 * the search; otherwise one row stands for the checkout.
 */
export function foldDiskDirs(dirs: DiskDir[], listedPaths: Set<string>): { rows: NotListedRow[]; worktreeHits: Map<string, string[]> } {
  const worktreeHits = new Map<string, string[]>();
  const rows: NotListedRow[] = [];
  for (const d of dirs) {
    if (listedPaths.has(d.path)) continue;
    const root = d.checkout ?? null;
    if (root && listedPaths.has(root)) {
      worktreeHits.set(root, [...(worktreeHits.get(root) ?? []), d.name]);
      continue;
    }
    const key = root ?? d.path;
    let row = rows.find((r) => r.path === key);
    if (!row) {
      row = { name: key.split("/").pop() || key, path: key, repo: !!root || d.repo, worktrees: [] };
      rows.push(row);
    }
    if (root) row.worktrees.push(d.name);
  }
  return { rows, worktreeHits };
}

export const worktreeLine = (names: string[]) =>
  `${names.length} worktree${names.length === 1 ? "" : "s"} · ${names.slice(0, 3).join(", ")}${names.length > 3 ? `, +${names.length - 3}` : ""}`;
