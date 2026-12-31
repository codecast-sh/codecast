// The Changes view of a deploy card (docs/architecture/changes.md CH13): the changes its commits landed as, each with the
// lines it added here, and one line for the commits with none. Pure.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { BoardRow, Carried } from "./board";

export type NamedRun = Pick<ShippingRun, "change_short_id" | "change_title" | "task_short_id" | "task_title">;

/** What a run carries, by its best name. */
export const runName = (r: NamedRun): string | null => r.change_title ?? r.task_title ?? r.change_short_id ?? r.task_short_id;

export type ChangeOfSha = (sha: string, repository?: string | null) => { short_id: string; title: string } | null;

/** The row of commits in no change, and the row of those nobody has said that of yet: the list holds only recent changes. */
export const NO_CHANGE = "no-change";
export const UNPLACED = "unplaced";
export const isLooseRow = (r: BoardRow): boolean => r.key === NO_CHANGE || r.key === UNPLACED;

/** `asked`: the server was asked which change this commit is, so finding none means it has none. */
export function changeRowsFor(c: Pick<Carried, "commits">, repository: string, isMine: (sessionId: string) => boolean, changeOf: ChangeOfSha, asked: (sha: string) => boolean): BoardRow[] {
  const rows = new Map<string, BoardRow>();
  for (const x of c.commits) {
    const change = changeOf(x.sha, repository);
    const key = change?.short_id ?? (asked(x.sha) ? NO_CHANGE : UNPLACED);
    const row: BoardRow = rows.get(key) ?? { key, label: change?.title ?? null, ...(change ? { change: change.short_id } : {}), commits: 0, mine: false, shas: [] };
    row.commits!++;
    row.shas!.push(x.sha);
    row.mine ||= !!x.session && isMine(x.session);
    if (x.insertions != null) row.insertions = (row.insertions ?? 0) + x.insertions;
    if (x.deletions != null) row.deletions = (row.deletions ?? 0) + x.deletions;
    rows.set(key, row);
  }
  const rank = (r: BoardRow) => (isLooseRow(r) ? 2 : r.mine ? 0 : 1);
  return [...rows.values()].map((r, i) => [r, i] as const).sort(([a, i], [b, j]) => rank(a) - rank(b) || i - j).map(([r]) => r);
}
