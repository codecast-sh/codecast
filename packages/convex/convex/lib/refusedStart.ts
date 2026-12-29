// A machine answered a start_session with an error: no agent runs, and the
// session's brief waits unsent on a row with no messages. Nothing else reports
// that, since every settle is judged from a daemon status or a transcript and
// this row has neither: `cast spawn --cloud --agent codex` read as working for
// good, and its parent waited on it (ct-117011). So the row carries the reason,
// which files it under Needs You (classifyWorkState), and a worker's parent is
// told through the settle report (workerSettle.performTellParent).
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isConversationSafetyBlocked } from "../conversationSafety";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "../inboxFilters";
import { sessionRunning } from "./sessionRunning";
import { isSpawnedWorker, type WorkerRow } from "./workerSettleTrigger";

// hand_wake_notified_key of a worker that never started: what it was last refused for, and whether its parent knows.
// The reason is kept here because session_error is rewritten by others (a held delivery words it its own way). Told, it
// reads as every settle told does, "<message_count>:<state>".
const UNTOLD = "start-refused:";
const TOLD = "0:start-refused:";
const reasonOf = (error: string) => error.split("\n")[0].slice(0, 300);

/** The key of a worker whose parent has heard that its start was refused for `reason`. */
export const refusedStartTold = (reason: string): string => TOLD + reason;

/** Whether a worker's refused start may still run: its machine, or a person, can start it for as long as its brief is queued. */
export function refusedStartPending(w: WorkerRow): boolean {
  return !w.message_count && !!w.has_pending_messages && /^(0:)?start-refused:/.test(w.hand_wake_notified_key ?? "");
}

/** Why this worker did not start, while its parent is still to hear it, else null. */
export async function refusedStartUntold(ctx: { db: any }, w: WorkerRow, now: number): Promise<string | null> {
  if (w.message_count || w.inbox_killed_at || !w.hand_wake_notified_key?.startsWith(UNTOLD)) return null;
  return (await sessionRunning(ctx, w._id, now)) ? null : w.hand_wake_notified_key.slice(UNTOLD.length);
}

/** A start_session came back with `error`. A session with history, or one running on another machine, is not one that
 *  never started. The parent hears one idle grace later, so a retry that works says nothing, and hears one reason once:
 *  the daemon can run a refused start again every few minutes. */
export async function noteRefusedStart(ctx: any, commandArgs: string | undefined, error: string): Promise<void> {
  let ref: unknown;
  try { ref = JSON.parse(commandArgs ?? "{}").conversation_id; } catch { return; }
  const id: Id<"conversations"> | null = typeof ref === "string" ? ctx.db.normalizeId("conversations", ref) : null;
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv || conv.message_count || conv.inbox_killed_at || await sessionRunning(ctx, conv._id, Date.now())) return;
  const reason = reasonOf(error);
  const tell = isSpawnedWorker(conv) && conv.hand_wake_notified_key !== refusedStartTold(reason);
  await ctx.db.patch(conv._id, {
    ...(isConversationSafetyBlocked(conv) ? {} : { session_error: error }),
    ...(tell ? { hand_wake_notified_key: UNTOLD + reason } : {}),
  });
  if (tell) await ctx.scheduler.runAfter(NEEDS_INPUT_IDLE_CHECK_DELAY_MS, internal.workerSettle.tellParent, { conversation_id: conv._id });
}
