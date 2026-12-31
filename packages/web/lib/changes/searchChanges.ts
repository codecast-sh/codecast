// The changes a search names (docs/architecture/changes.md CH13): by title, id, branch and pull request number, and by the
// id and title of the task that carried its run before changes had ids. Cmd+K, the search page and the phone's search read
// this one matcher. Pure, relative imports only.
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { matchScore } from "../mentionRanking";
import { carriedFound, matchRows } from "../universalSearch";
import { codeChangeReserved } from "./record";

type Carrier = { short_id?: string; title?: string; carrier_of?: string; workspace?: string };
/** A change's carrier task, by the change's id. */
export type Carriers = ReadonlyMap<string, Carrier>;

const read = new WeakMap<object, Carriers>();
/** Each change's carrier among these tasks. One pass over a tasks collection, kept with it. */
export function carriersOf(tasks: Record<string, Carrier> | undefined): Carriers {
  if (!tasks) return new Map();
  let held = read.get(tasks);
  if (!held) {
    const map = new Map<string, Carrier>();
    for (const id in tasks) if (tasks[id]?.carrier_of) map.set(tasks[id].carrier_of!, tasks[id]);
    read.set(tasks, (held = map));
  }
  return held;
}

const codeNames = (c: CodeChangeRow) => [c.branch, c.pr_number ? `#${c.pr_number}` : null, c.pr_number && c.repository ? `${c.repository}#${c.pr_number}` : null];
const carrierOf = (c: CodeChangeRow, carriers: Carriers | undefined) => {
  const task = carriers?.get(c._id);
  return task && carriedFound(task, { [c._id]: c }) ? task : undefined;
};

export function matchChanges(rows: readonly CodeChangeRow[], query: string, cap: number, carriers?: Carriers): CodeChangeRow[] {
  const named = rows.filter((c) => !codeChangeReserved(c));
  return matchRows(named, query, (c) => {
    const was = carrierOf(c, carriers);
    return [c.title, c.short_id, ...codeNames(c), was?.short_id, was?.title];
  }, cap, (c) => c.updated_at);
}

/** What of a change a query matched, when neither its title nor its id says it: its branch, its pull request, the task it was. */
export function matchedBy(c: CodeChangeRow, query: string, carriers?: Carriers): string | null {
  const q = query.trim().toLowerCase();
  const hit = (s: string | null | undefined): s is string => !!s && matchScore(s, q) !== Infinity;
  if (!q || hit(c.title) || hit(c.short_id)) return null;
  const was = carrierOf(c, carriers);
  return codeNames(c).find(hit) ?? (was && (hit(was.short_id) || hit(was.title)) ? was.short_id ?? null : null);
}
