// Who drives a trigger's run parked at a usage limit: the trigger, or account recovery, never both. The side that takes the
// run writes it down in the same mutation, so the other reads it and stands aside.
//  - Recovery takes it where it queues the continue, the restart or the switch (settleParkedTrigger).
//  - The trigger takes it at its claim: a Claude run keeps its session, and recovery leaves a run its trigger is running
//    (heldByTrigger). Any other client starts anew, so the claim clears the old run's limit flag (releaseReplacedRun, in
//    roleRouteUp.ts with the rest of the claim's and the report's writes, which agentTasks.ts loads already).
import type { Doc } from "../_generated/dataModel";
import { patchTask, type TaskCtx } from "./agentTaskRows";
import { completedTaskRunFields } from "./roleRouteUp";

export const CONTINUED_BY_RECOVERY = "Continued in its own session after a usage limit";

/** Recovery continues `conv`, and its trigger is parked on it: the park is settled as the one run it is (it counts once, a
 *  repeating trigger goes to its next regular slot and a one-off is completed) and the trigger stops waiting for the
 *  reset. Wakes nobody and says nothing is finished. False when no trigger is parked on this conversation. */
export async function settleParkedTrigger(ctx: TaskCtx, conv: Doc<"conversations">, now: number): Promise<boolean> {
  if (!conv.agent_task_id || !conv.session_id) return false;
  const task: Doc<"agent_tasks"> | null = await ctx.db.get(conv.agent_task_id);
  if (!task || task.status !== "scheduled" || task.parked_run_session_uuid !== conv.session_id) return false;
  await patchTask(ctx, task, {
    ...completedTaskRunFields(task, now, { summary: CONTINUED_BY_RECOVERY, conversation_id: String(conv._id), run_session_uuid: conv.session_id }),
    requested_run_source: undefined,
    continued_run_session_uuid: conv.session_id,
  });
  return true;
}

/** The ids of the conversations among `convs` that their trigger is running now (it claimed the parked run and resumed it),
 *  which no recovery pass or press may continue as well. */
export async function heldByTrigger(ctx: TaskCtx, convs: Doc<"conversations">[]): Promise<Set<string>> {
  const held = new Set<string>();
  for (const conv of convs) {
    if (!conv.agent_task_id) continue;
    const task: Doc<"agent_tasks"> | null = await ctx.db.get(conv.agent_task_id);
    if (task?.status === "running" && (task.parked_run_session_uuid === conv.session_id || String(task.last_run_conversation_id) === String(conv._id))) held.add(String(conv._id));
  }
  return held;
}
