// A priority as the store's task rows say it stands now. The server sends each
// row its items, its critical tasks and its work path as last settled (convex
// lib/priorityLinks settleStatus, a scheduled mutation after a task write),
// while a task closed here paints first in the store's own task row. So every
// reader lays the store's task rows over the row at read time, in
// lib/liveEntities style: each task item's status, priority and title, a
// session's stand-in task, the critical counts, and the work path and the
// status it gives (shared/contracts/priorities isCriticalTask, taskInFlight,
// pathStatus): done, or for a session-run priority evaluating, as its work
// stops, and back to active as work goes back in flight. Nothing is stored.
// Both apps read it, so it imports by relative path only.
import { isCriticalTask, pathStatus, taskInFlight, type PriorityItem, type PriorityItemState, type PriorityRow } from "@codecast/shared/contracts/priorities";
import { makeCollectionSig } from "@platform/engine";
import { lookup } from "./liveEntities";

/** What the overlay reads of a store task row. */
type TaskFacts = { title?: string; status?: string; priority?: string; updated_at?: number; closed_at?: number | null };
type Tasks = Record<string, TaskFacts | undefined> | undefined | null;
/** What the overlay reads of a store plan row: its status, which a Done or Drop on the list sets here first. */
type PlanFacts = { status?: string };
type Plans = Record<string, PlanFacts | undefined> | undefined | null;

/** A task as its item sorts (convex priorityRead taskState): done or dropped is done; started is idle; else not started. */
export function taskItemState(status: string): PriorityItemState {
  if (status === "done" || status === "dropped") return "done";
  return status === "in_progress" || status === "in_review" ? "idle" : "unstarted";
}

/** The task an item names, by short id, with what the server read of it: a task item's own, or the one a session stands for. */
function namedTask(i: PriorityItem): { id: string; status: string; priority: string } | null {
  if (i.kind === "task") return { id: i.short_id, status: i.status, priority: i.priority };
  if (i.kind === "session" && i.task && i.task_status && i.task_priority) return { id: i.task, status: i.task_status, priority: i.task_priority };
  return null;
}

const NO_ITEMS: PriorityItem[] = [];

/** A store task row that says something the item does not. */
function differs(t: TaskFacts | undefined, was: { status: string; priority: string }, title?: string): t is TaskFacts & { status: string; priority: string } {
  return !!t?.status && !!t.priority && (t.status !== was.status || t.priority !== was.priority || (title !== undefined && !!t.title && t.title !== title));
}

/**
 * A digest of what the overlay reads of every store task row (makeCollectionSig,
 * memoized by the collection ref): what a reader subscribes to, so a heartbeat
 * or an unrelated field wakes nothing, and the subscription compares a short
 * string (the typing budget).
 */
export const liveTasksSig: (tasks: Record<string, TaskFacts>) => string = makeCollectionSig<TaskFacts>(
  (t) => `${t.status ?? ""}:${t.priority ?? ""}:${t.title ?? ""}:${t.closed_at ?? ""}`,
);

/** The same for the store's plan rows: their statuses alone. */
export const livePlansSig: (plans: Record<string, PlanFacts>) => string = makeCollectionSig<PlanFacts>((p) => p.status ?? "");

/** A plan item as its store row says it stands: done or abandoned is done (convex priorityRead planState), a reopened one idle. */
function livePlan(i: PriorityItem, plans: Plans): PriorityItem | null {
  if (i.kind !== "plan") return null;
  const status = (lookup(plans as Record<string, any>, i.short_id) as PlanFacts | undefined)?.status;
  if (!status || status === i.status) return null;
  const closed = status === "done" || status === "abandoned";
  return { ...i, status, state: closed ? "done" : i.state === "done" ? "idle" : i.state };
}

const laid = new WeakMap<PriorityRow, { sig: string; row: PriorityRow }>();

/**
 * The row with the store's task rows laid on (and its plans' statuses), or the
 * row itself when none of the tasks or plans its items name says anything new. The counts move by the
 * difference each changed task makes against what the server counted (its
 * item's status and priority), so a row whose items leave some tasks out
 * (items_partial, items_cut) still counts right; a session's stand-in task
 * moves only the critical counts, since the work path counts the session
 * itself. The status follows (pathStatus): its work stopping finishes it, or
 * moves a session-run one to evaluating, and work back in flight makes it
 * active, the person's own and a set aside standing. The same object while
 * the tasks it reads are unchanged.
 */
export function withLiveTasks(row: PriorityRow, tasks: Tasks, plans?: Plans): PriorityRow {
  const items = row.items ?? NO_ITEMS;
  let sig = "";
  for (const i of items) {
    const p = livePlan(i, plans);
    if (p) sig += `${i.short_id}:${(p as { status: string }).status};`;
    const n = namedTask(i);
    const t = n ? (lookup(tasks as Record<string, any>, n.id) as TaskFacts | undefined) : undefined;
    if (n && differs(t, n, i.kind === "task" ? i.title : undefined)) sig += `${n.id}:${t.status}:${t.priority}:${t.title ?? ""}:${t.closed_at ?? ""};`;
  }
  if (!sig) return row;
  const kept = laid.get(row);
  if (kept?.sig === sig) return kept.row;

  let done = row.counts.critical_done;
  let total = row.counts.critical_total;
  let finished = row.counts.finished ?? 0;
  let inFlight = row.counts.in_flight ?? 0;
  let closedAt = 0;
  const next = items.map((i): PriorityItem => {
    const p = livePlan(i, plans);
    if (p) return p;
    const n = namedTask(i);
    const t = n ? (lookup(tasks as Record<string, any>, n.id) as TaskFacts | undefined) : undefined;
    if (!n || !differs(t, n, i.kind === "task" ? i.title : undefined)) return i;
    const was = { priority: n.priority, status: n.status };
    const now = { priority: t.priority, status: t.status };
    total += Number(isCriticalTask(now)) - Number(isCriticalTask(was));
    done += Number(isCriticalTask(now) && now.status === "done") - Number(isCriticalTask(was) && was.status === "done");
    if (i.kind === "task") {
      finished += Number(now.status === "done") - Number(was.status === "done");
      inFlight += Number(taskInFlight(now.status)) - Number(taskInFlight(was.status));
      if (now.status === "done") closedAt = Math.max(closedAt, t.closed_at ?? t.updated_at ?? Date.now());
    }
    if (i.kind === "task") return { ...i, status: t.status, priority: t.priority, title: t.title || i.title, critical: isCriticalTask(now), state: taskItemState(t.status), closed_at: t.closed_at ?? i.closed_at };
    return { ...i, task_status: t.status, task_priority: t.priority } as PriorityItem;
  });
  // A row the server has not settled under the work path (no finished/in_flight: its baseline is unknown) moves only its critical counts and keeps its status.
  const settled = row.counts.finished != null && row.counts.in_flight != null;
  const work = settled ? { finished: Math.max(0, finished), in_flight: Math.max(0, inFlight) } : {};
  const counts = { ...row.counts, critical_done: Math.max(0, done), critical_total: Math.max(0, total), ...work };
  // Against the counts the server settled at, as it judges a reopen.
  const status = settled ? pathStatus({ ...row, ...row.counts }, { finished: Math.max(0, finished), in_flight: Math.max(0, inFlight) }, { sessionRun: !!row.session_run, asleep: (row.snoozed_until ?? 0) > Date.now() }) : null;
  const out: PriorityRow = { ...row, items: next, counts };
  if (status === "done") {
    out.status = "done";
    out.status_set_by = "pass";
    out.done_at = Math.max(row.done_at ?? 0, closedAt) || Date.now();
    out.snoozed_until = null;
  } else if (status === "active") {
    out.status = "active";
    out.done_at = null;
  } else if (status === "evaluating") {
    out.status = "evaluating";
  }
  laid.set(row, { sig, row: out });
  return out;
}
