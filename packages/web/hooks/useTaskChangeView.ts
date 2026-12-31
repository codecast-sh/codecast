// How a task's page tells its code changes (docs/architecture/changes.md CH13): the changes it lists, the runs none of
// them holds, and whether the rows take the place of the page's older flow blocks. A run is held only by a change that is
// listed: one whose change this reader may not open, or that belongs to another task, is told as a run. A task with no
// change keeps the page it has, and so does one whose run going on now no listed change holds: nothing else on the page
// would say it.
import { useMemo } from "react";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { isLiveRun, type ReportRun } from "../lib/line/runReport";
import { useCodeChange, useTaskCodeChanges } from "./useCodeChanges";
import { useCollectionRows } from "./useCollectionRows";
import { useTaskRuns } from "./useSyncRuns";

export type ChangeTask = { _id: string; workflow_run_id?: string | null; carrier_of?: string | null };
export type TaskChangeView = {
  /** Newest first. */
  changes: CodeChangeRow[];
  /** The task's runs that no change holds, newest first. */
  looseRuns: ReportRun[];
  /** The rows replace the flow strip, the run panel, the line's chip and story, and the evidence a change keeps itself. */
  replaces: boolean;
  /** The task exists only because a run needed one: its page leads with what it carried. */
  carrier: boolean;
  /** Its run or its record names a change the list has not answered for: one row's place is held, so nothing moves. */
  pending: boolean;
};

const rowSig = (c: CodeChangeRow) => `${c.updated_at}`;
const newestFirst = (a: CodeChangeRow, b: CodeChangeRow) => b.created_at - a.created_at;

type Listed = ReadonlyArray<Pick<CodeChangeRow, "_id">>;
const heldBy = (changes: Listed, run: ReportRun) => !!run.change_id && changes.some((c) => c._id === run.change_id);

/** Pure: whether a task's rows may stand for its runs. */
export function changesReplaceRuns(changes: Listed, runs: ReadonlyArray<ReportRun>, current: string | null | undefined): boolean {
  if (!changes.length) return false;
  return !runs.some((r) => isLiveRun(r) && !heldBy(changes, r) && (r._id === current || !current));
}

export function useTaskChangeView(task: ChangeTask | null | undefined): TaskChangeView {
  const { changes: own, ready, answer } = useTaskCodeChanges(task?._id);
  const runs = useTaskRuns<ReportRun>(task?._id);
  const of = task?.carrier_of ?? null;
  // A carrier is no change's task: its rows are the change it names and those its runs were attempts at.
  const named = useCodeChange(of);
  const carried = of ? [...new Set([of, ...runs.map((r) => r.change_id).filter((id): id is string => !!id)])].sort().join(",") : "";
  const where = useMemo(() => {
    const ids = new Set(carried ? carried.split(",") : []);
    return (c: CodeChangeRow) => ids.has(c._id);
  }, [carried]);
  const held = useCollectionRows<CodeChangeRow>("codeChanges", { where, sig: rowSig, sort: newestFirst });
  const current = task?.workflow_run_id ?? null;
  const run = current ? runs.find((r) => r._id === current) : undefined;
  // Waited for until the list answers without it, or cannot answer; an answer that names it is a moment from the store.
  const awaited = of ? !named.refused && !named.error : !!run?.change_id && (!ready || !!answer?.some((c) => c._id === run.change_id));
  return useMemo(() => {
    const changes = held.length ? [...held, ...own.filter((c) => !held.some((h) => h._id === c._id))].sort(newestFirst) : own;
    const pending = awaited && (of ? !changes.length : !heldBy(changes, run!));
    return {
      changes, pending,
      looseRuns: pending ? [] : runs.filter((r) => !heldBy(changes, r)),
      replaces: pending || changesReplaceRuns(changes, runs, current),
      carrier: !!of && (pending || changes.length > 0),
    };
  }, [own, held, runs, current, run, of, awaited]);
}
