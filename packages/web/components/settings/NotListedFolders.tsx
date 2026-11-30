import { useState } from "react";
import { Folder, GitBranch } from "lucide-react";
import { Button } from "../ui/button";
import { worktreeLine, type NotListedRow } from "../../lib/notListedFolders";

const ROWS_SHOWN = 5;

const ROW = "flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-sol-bg-highlight/30 sm:px-5";

/** The "Not listed" group under Sharing's listed folders: each with an Add,
 *  the typed path itself, then one status line. */
export function NotListedFolders({ rows, typed, looking, emptyLabel, adding, onAdd, prettyPath }: {
  rows: NotListedRow[];
  /** The typed path itself: first when browsing into it, else after the matches;
   *  `missing` when the daemon said it is not on this machine. */
  typed: { path: string; missing: boolean; first: boolean } | null;
  looking: boolean;
  emptyLabel: string | null;
  adding: boolean;
  onAdd: (path: string) => void;
  prettyPath: (path: string) => string;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? rows : rows.slice(0, ROWS_SHOWN);
  const typedRow = typed && (
    <div className={ROW}>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Folder className="h-4 w-4 flex-shrink-0 text-sol-text-dim" />
        <div className="min-w-0">
          <div className="truncate font-mono text-sm text-sol-text-muted">{prettyPath(typed.path)}</div>
          {typed.missing && <div className="text-meta text-sol-text-dim">Not on this Mac</div>}
        </div>
      </div>
      <Button variant="outline" size="sm" disabled={adding} onClick={() => onAdd(typed.path)}>Add</Button>
    </div>
  );
  return (
    <>
      <div className="flex items-baseline gap-1.5 bg-sol-bg-alt/50 px-4 py-1.5 sm:px-5">
        <span className="text-mark font-semibold uppercase tracking-[0.14em] text-sol-text-dim">Not listed</span>
      </div>
      <div className="divide-y divide-sol-border/40">
        {typed?.first && typedRow}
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
        {typed && !typed.first && typedRow}
        {rows.length > shown.length && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="w-full px-4 py-2 text-left text-xs text-sol-text-dim hover:bg-sol-bg-highlight/30 hover:text-sol-text sm:px-5"
          >
            Show {rows.length - shown.length} more
          </button>
        )}
        {looking && <div className="px-4 py-2.5 text-sm text-sol-text-dim sm:px-5">Looking…</div>}
        {emptyLabel && <div className="px-4 py-2.5 text-sm text-sol-text-dim sm:px-5">{emptyLabel}</div>}
      </div>
    </>
  );
}
