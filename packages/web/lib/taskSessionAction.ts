/** What one press does for a task: nothing while a session is live (it holds
 *  the task), Resume when the last session finished and the viewer runs it,
 *  else Start. Done, dropped and line-problem tasks take neither: a line
 *  problem is run by its line (learning-loop.md LL5). */
export type TaskSessionAction = "start" | "resume" | null;

export type TaskSessionRead = { _id: string; live: boolean; updated: number; own: boolean; messages: number; agentType?: string };

export function taskSessionAction(
  task: { status?: string | null; cause?: unknown } | null | undefined,
  top: TaskSessionRead | null | undefined,
): TaskSessionAction {
  if (!task || task.status === "done" || task.status === "dropped" || task.cause) return null;
  if (top?.live) return null;
  // A session with no messages never started an agent, so there is nothing to resume.
  if (top && top.own && top.messages > 0) return "resume";
  return "start";
}
