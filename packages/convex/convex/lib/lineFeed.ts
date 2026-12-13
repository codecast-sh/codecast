import type { Doc } from "../_generated/dataModel";

const OPEN_PROBLEM_STATUSES = ["backlog", "open", "in_progress", "in_review"] as const;

/** Whether the line feed (listOpenForLines) answers for a flow decision on this task in this workspace: the task is an
 *  open problem of the workspace. A flow decision on any other task (a change flow's gate on a plain task) is the Team
 *  feed's (decisionTeamList). One gap remains: listOpenForLines reads an open problem in a line-trial project only
 *  through its waiting trial card, so such a decision with no waiting card reaches neither feed. */
export function lineFeedHoldsTask(task: Pick<Doc<"tasks">, "cause" | "workspace" | "status"> | null | undefined, workspace: string): boolean {
  return !!task?.cause && task.workspace === workspace && (OPEN_PROBLEM_STATUSES as readonly string[]).includes(task.status);
}
