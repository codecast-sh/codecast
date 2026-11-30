import { useState } from "react";
import { Folder, GitBranch } from "lucide-react";
import { Button } from "../ui/button";
import type { DiskDir } from "../../lib/utils";

const ROWS_SHOWN = 5;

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

const ROW = "flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-sol-bg-highlight/30 sm:px-5";

/** The "Not listed" group under Sharing's listed folders: each with an Add,
 *  then a typed path that is not on this machine, then one status line. */
export function NotListedFolders({ rows, typedPath, looking, emptyLabel, adding, onAdd, prettyPath }: {
  rows: NotListedRow[];
  /** A typed absolute path no folder here matched; it can still be added. */
  typedPath: string | null;
  looking: boolean;
  emptyLabel: string | null;
  adding: boolean;
  onAdd: (path: string) => void;
  prettyPath: (path: string) => string;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? rows : rows.slice(0, ROWS_SHOWN);
  return (
    <>
      <div className="flex items-baseline gap-1.5 bg-sol-bg-alt/50 px-4 py-1.5 sm:px-5">
        <span className="text-mark font-semibold uppercase tracking-[0.14em] text-sol-text-dim">Not listed</span>
      </div>
      <div className="divide-y divide-sol-border/40">
        {shown.map((dir) => (
          <div key={dir.path} className={ROW}>
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {dir.repo ? <GitBranch className="h-4 w-4 flex-shrink-0 text-sol-text-dim" /> : <Folder className="h-4 w-4 flex-shrink-0 text-sol-text-dim" />}
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-sol-text-muted">{dir.name}</div>
                <div className="truncate font-mono text-meta text-sol-text-muted">{prettyPath(dir.path)}</div>
                {dir.worktrees.length > 0 && <div className="truncate text-meta text-sol-text-dim">{worktreeLine(dir.worktrees)}</div>}
              </div>
            </div>
            <Button variant="outline" size="sm" disabled={adding} onClick={() => onAdd(dir.path)}>Add</Button>
          </div>
        ))}
        {rows.length > shown.length && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="w-full px-4 py-2 text-left text-xs text-sol-text-dim hover:bg-sol-bg-highlight/30 hover:text-sol-text sm:px-5"
          >
            Show {rows.length - shown.length} more
          </button>
        )}
        {typedPath && (
          <div className={ROW}>
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <Folder className="h-4 w-4 flex-shrink-0 text-sol-text-dim" />
              <div className="min-w-0">
                <div className="truncate font-mono text-sm text-sol-text-muted">{prettyPath(typedPath)}</div>
                <div className="text-meta text-sol-text-dim">Not on this Mac</div>
              </div>
            </div>
            <Button variant="outline" size="sm" disabled={adding} onClick={() => onAdd(typedPath)}>Add</Button>
          </div>
        )}
        {looking && <div className="px-4 py-2.5 text-sm text-sol-text-dim sm:px-5">Looking…</div>}
        {emptyLabel && <div className="px-4 py-2.5 text-sm text-sol-text-dim sm:px-5">{emptyLabel}</div>}
      </div>
    </>
  );
}
