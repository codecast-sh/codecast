// The priority pass's say over a linked task's own priority (pl-1199): it
// marks a task critical (high) or not (medium), and only where it may
// (passMayTier). The pass's input shows the choice
// (priorityPassInputs) and writePlan checks it again before it writes.
//
// Leaf: reads rows only.

import type { Doc, Id } from "../_generated/dataModel";

/**
 * Whether a person chose this task's priority: they made the task themselves
 * (source "human": the web and phone create), or its history holds a priority
 * edit by a person outside any session, however long ago. An edit made in a
 * session (`conversation_id`) is its agent's, as an agent's create-time
 * priority is a default the pass may change.
 */
export async function personChosePriority(ctx: { db: any }, task: Pick<Doc<"tasks">, "_id" | "source">): Promise<boolean> {
  if (task.source === "human") return true;
  const edit = await ctx.db
    .query("task_history")
    .withIndex("by_task_id", (q: any) => q.eq("task_id", task._id))
    .order("desc")
    .filter((q: any) => q.and(q.eq(q.field("field"), "priority"), q.eq(q.field("actor_type"), "user"), q.eq(q.field("conversation_id"), undefined)))
    .first();
  return edit !== null;
}

/**
 * Whether the pass may set this task's priority for `owner`'s priority. Never
 * a task synced from Linear or GitHub (its priority is the provider's, and a
 * write here pushes back over a teammate's), never a teammate's task (made by
 * and assigned to someone else: two people's passes would flip it), and never
 * one whose priority a person chose.
 */
export async function passMayTier(ctx: { db: any }, task: Pick<Doc<"tasks">, "_id" | "source" | "external" | "user_id" | "assignee">, owner: Id<"users">): Promise<boolean> {
  if (task.external || task.source === "import") return false;
  if (String(task.user_id) !== String(owner) && task.assignee !== String(owner)) return false;
  return !(await personChosePriority(ctx, task));
}
/** The priority the pass's tier gives a task, or null when it keeps its own: critical lifts it to high unless it is urgent or high; not critical brings urgent or high down to medium. */
export function tierPriority(priority: string | undefined, critical: boolean): "high" | "medium" | null {
  const top = priority === "urgent" || priority === "high";
  if (critical) return top ? null : "high";
  return top ? "medium" : null;
}
