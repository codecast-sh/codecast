// Where the right-click menus' "Move to priority" can put a session or a
// task: the viewer's open priorities, numbered and ordered as /priorities
// numbers them, grouped by workspace with the active one first.
import { priorityPositions, type PriorityRow } from "@codecast/shared/contracts/priorities";
import { isOpen } from "./priorityFilters";

export type PriorityTarget = { shortId: string; title: string; rank: number; id: string };
export type PriorityTargetGroup = { workspace: string; targets: PriorityTarget[] };

/** The viewer's open priorities by workspace (only `workspace`'s when given), the active workspace first, each in rank order. */
export function priorityMoveTargets(rows: readonly PriorityRow[], active: string | null, workspace?: string): PriorityTargetGroup[] {
  const open = rows.filter((r) => r.mine && isOpen(r) && (!workspace || r.workspace === workspace));
  const ranks = priorityPositions(open, (r) => String(r._id));
  const groups = new Map<string, PriorityTarget[]>();
  for (const r of open) {
    const list = groups.get(r.workspace) ?? [];
    list.push({ shortId: r.short_id, title: r.title, rank: ranks.get(String(r._id)) ?? 0, id: String(r._id) });
    groups.set(r.workspace, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => Number(b === active) - Number(a === active) || a.localeCompare(b))
    .map(([ws, targets]) => ({ workspace: ws, targets: targets.sort((a, b) => a.rank - b.rank) }));
}
