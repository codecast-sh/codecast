// Whether two rows are about the same work (docs/architecture/changes.md CH9, CH10): one change, and for runs with none,
// one task, as before changes. A leaf.
import type { Id } from "../_generated/dataModel";

type IdLike = string | null | undefined;
type Work = { change_id?: IdLike; task_id?: IdLike; run_id?: IdLike };

/** The one key carries, runs and stops are compared by: the change, else the task, else the run. Null when a row names none of them, and two nulls are never the same work. */
export function workKey(row: Work): string | null {
  if (row.change_id) return `change:${row.change_id}`;
  if (row.task_id) return `task:${row.task_id}`;
  return row.run_id ? `run:${row.run_id}` : null;
}

type RunIds = { _id: IdLike; change_id?: IdLike; task_id?: IdLike };
/** A run's key. It always has one, since a run is itself. */
export const runWorkKey = (run: RunIds): string => workKey({ change_id: run.change_id, task_id: run.task_id, run_id: run._id })!;

/** Whether two carries, runs or stops are the same work: one run, else one change, else one task where neither names a change. */
export function sameWork(a: Work, b: Work): boolean {
  if (a.run_id && String(a.run_id) === String(b.run_id ?? "")) return true;
  if (a.change_id || b.change_id) return String(a.change_id ?? "") === String(b.change_id ?? "");
  return !!a.task_id && String(a.task_id) === String(b.task_id ?? "");
}
export const sameRunWork = (a: RunIds, b: RunIds): boolean => sameWork({ ...a, run_id: a._id }, { ...b, run_id: b._id });

/** How many works some runs are on. */
export const worksOf = (runs: ReadonlyArray<RunIds>): number => new Set(runs.map(runWorkKey)).size;

/** The rows about the work a run is on: its change's, else its task's that name no change. `read` runs one of the table's two indexes. */
export async function rowsOfWork<T extends { change_id?: IdLike }>(run: { change_id?: Id<"code_changes">; task_id?: Id<"tasks"> }, read: { change: (id: Id<"code_changes">) => Promise<T[]>; task: (id: Id<"tasks">) => Promise<T[]> }): Promise<T[]> {
  if (run.change_id) return read.change(run.change_id);
  return run.task_id ? (await read.task(run.task_id)).filter((r) => !r.change_id) : [];
}
