// The priority pass's say over a linked task's own priority (pl-1199): it
// marks a task critical (high) or not (medium), and only where no person
// chose that task's priority. The pass's input shows the choice
// (priorityPassInputs) and writePlan checks it again before it writes.
//
// Leaf: reads rows only.

import type { Doc } from "../_generated/dataModel";

/** The most history rows read per task looking for a person's priority edit. */
const HISTORY_READ = 200;

/**
 * Whether a person chose this task's priority: they made the task themselves
 * (source "human": the web and phone create), or its history holds a priority
 * edit by a person outside any session. An edit made in a session
 * (`conversation_id`) is its agent's, as an agent's create-time priority is a
 * default the pass may change.
 */
export async function personChosePriority(ctx: { db: any }, task: Pick<Doc<"tasks">, "_id" | "source">): Promise<boolean> {
  if (task.source === "human") return true;
  const rows: Doc<"task_history">[] = await ctx.db.query("task_history").withIndex("by_task_id", (q: any) => q.eq("task_id", task._id)).take(HISTORY_READ);
  return rows.some((r) => r.field === "priority" && r.actor_type === "user" && !r.conversation_id);
}

/** The priority the pass's tier gives a task, or null when it keeps its own: critical lifts it to high unless it is urgent or high; not critical brings urgent or high down to medium. */
export function tierPriority(priority: string | undefined, critical: boolean): "high" | "medium" | null {
  const top = priority === "urgent" || priority === "high";
  if (critical) return top ? null : "high";
  return top ? "medium" : null;
}
