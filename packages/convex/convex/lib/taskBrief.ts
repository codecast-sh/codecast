import type { Id } from "../_generated/dataModel";
import { buildTaskSpawnPrompt, taskSpawnLead } from "@codecast/shared/tasks";

// A leaf on purpose: pendingMessages.ts imports these, and its static closure is
// budgeted (entryClosure.test.ts). lib/taskLaunch.ts reaches inboxFilters,
// projectPaths and privacy, which put every entry behind pendingMessages over.

/**
 * A session started to do a task from the new-session composer (createSession
 * task_start, stamped on the row) gets the task's brief with its first message,
 * under the person's words, as spawnSessionForTask's start gives it
 * (buildTaskSpawnPrompt). A session only linked to a task (a task page's chat,
 * the ops Fix start) is left alone. First: nothing in the session yet and
 * nothing else ever queued to it. `clientId`: a resend of the same message is
 * briefed the same way, so its de-duplication still matches.
 */
export async function withTaskBrief(
  ctx: { db: any },
  conversation: { _id: Id<"conversations">; active_task_id?: Id<"tasks">; task_start?: boolean; message_count?: number } | null | undefined,
  content: string,
  clientId?: string,
): Promise<string> {
  if (!conversation?.task_start || !conversation.active_task_id || (conversation.message_count ?? 0) > 0) return content;
  const queued = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversation._id))
    .take(2);
  if (queued.some((row: { client_id?: string }) => !clientId || row.client_id !== clientId)) return content;
  const task = await ctx.db.get(conversation.active_task_id);
  return task ? buildTaskSpawnPrompt(task, content) : content;
}

/** Whether `stored` is `content` with the task's brief under it (withTaskBrief): how a resend of a task session's
 *  first message still matches the row its first attempt wrote. */
export function isBriefOf(stored: string, content: string): boolean {
  return taskSpawnLead(stored) === content.trim();
}
