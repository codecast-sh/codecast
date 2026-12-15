// The priority a task is connected to, read off the store's priority rows
// (convex priorities.list). A priority's `items` name the task itself, the
// live session standing for it (`task`), or the plan it sits in, so a task
// counts as on a priority through any of the three. The task's card and page
// name it.
import type { PriorityRow } from "@codecast/shared/contracts/priorities";

type TaskRef = { short_id?: string; plan?: { short_id?: string } | null };

function names(row: PriorityRow, task: string, plan: string | undefined): boolean {
  return row.items.some((item) => {
    if (item.kind === "task") return item.short_id === task;
    if (item.kind === "plan") return !!plan && item.short_id === plan;
    return item.task === task || (!!plan && item.plan === plan);
  });
}

/** The priority that links `task`, or null. When several do: an active one first, then the viewer's own, then the best rank. */
export function priorityOfTask(rows: readonly PriorityRow[], task: TaskRef | null | undefined): PriorityRow | null {
  const id = task?.short_id;
  if (!id) return null;
  const plan = task.plan?.short_id || undefined;
  const linked = rows.filter((r) => r.status !== "merged" && names(r, id, plan));
  linked.sort((a, b) =>
    Number(b.status === "active") - Number(a.status === "active")
    || Number(b.mine) - Number(a.mine)
    || (a.rank ?? Infinity) - (b.rank ?? Infinity));
  return linked[0] ?? null;
}
