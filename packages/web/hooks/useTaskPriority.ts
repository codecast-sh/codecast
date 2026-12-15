// Reader: the priority a task is connected to (lib/taskPriorityLink), from the
// store's priority rows, which the sync host's feeders keep a minute fresh.
import { useMemo } from "react";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { priorityOfTask } from "../lib/taskPriorityLink";
import { usePriorities } from "./usePriorityRows";

export function useTaskPriority(task: { short_id?: string; plan?: { short_id?: string } | null } | null | undefined): PriorityRow | null {
  const rows = usePriorities();
  const id = task?.short_id;
  const plan = task?.plan?.short_id;
  return useMemo(() => priorityOfTask(rows, id ? { short_id: id, plan: plan ? { short_id: plan } : null } : null), [rows, id, plan]);
}
