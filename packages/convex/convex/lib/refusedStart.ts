// A machine answered a start_session with an error: no agent runs, and the
// session's brief waits unsent on a row with no messages. Nothing else reports
// that, since every settle is judged from a daemon status or a transcript and
// this row has neither: `cast spawn --cloud --agent codex` read as working for
// good, and its parent waited on it (ct-117011). So the row carries the reason,
// which files it under Needs You (classifyWorkState), and a worker's parent is
// told through the settle report (workerSettle.performTellParent).
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { NEEDS_INPUT_IDLE_CHECK_DELAY_MS } from "../inboxFilters";
import { isSpawnedWorker, type WorkerRow } from "./workerSettleTrigger";

/** hand_wake_notified_key of a worker whose refused start its parent has not been told of. */
const REFUSED_START_KEY = "start-refused";

/** The window conversations.setSessionError counts a session as running in. */
const RUNNING_MS = 2 * 60_000;

function running(session: { last_heartbeat?: number } | null, now: number): boolean {
  return now - (session?.last_heartbeat ?? 0) < RUNNING_MS;
}

/** Whether the parent is still to be told that this worker did not start. */
export function startRefusedUntold(w: WorkerRow, session: { last_heartbeat?: number } | null, now: number): boolean {
  return !w.message_count && !w.inbox_killed_at && w.hand_wake_notified_key === REFUSED_START_KEY && !running(session, now);
}

/** A start_session came back with `error`. A session with history, or one running on another machine, is not one that
 *  never started. The parent hears one idle grace later, so a retry that works says nothing. */
export async function noteRefusedStart(ctx: any, commandArgs: string | undefined, error: string): Promise<void> {
  let ref: unknown;
  try { ref = JSON.parse(commandArgs ?? "{}").conversation_id; } catch { return; }
  const id: Id<"conversations"> | null = typeof ref === "string" ? ctx.db.normalizeId("conversations", ref) : null;
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv || conv.message_count || conv.inbox_killed_at) return;
  const sessions = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).collect();
  if (sessions.some((s: any) => running(s, Date.now()))) return;
  const worker = isSpawnedWorker(conv);
  await ctx.db.patch(conv._id, {
    ...(conv.session_error ? {} : { session_error: error }),
    ...(worker ? { hand_wake_notified_key: REFUSED_START_KEY } : {}),
  });
  if (worker) await ctx.scheduler.runAfter(NEEDS_INPUT_IDLE_CHECK_DELAY_MS, internal.workerSettle.tellParent, { conversation_id: conv._id });
}
