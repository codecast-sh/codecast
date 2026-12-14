import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";

/**
 * A resume waiting for the machine it targets: a `cast migrate move` (or the
 * web's Run on this device) whose destination has not run it yet. Readouts show
 * it so a move that is only queued never reads as one that failed.
 */
export type QueuedResume = { device_id: string; queued_at: number; picked_up_at: number | null };

/** The viewer's unexecuted resume per conversation, newest first, still within the command TTL. */
export async function queuedResumesByConversation(
  ctx: { db: any },
  userId: any,
  now = Date.now(),
): Promise<Map<string, QueuedResume>> {
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) =>
      q.eq("user_id", userId).eq("executed_at", undefined).gte("_creationTime", now - DAEMON_COMMAND_TTL_MS))
    .order("desc")
    .take(200);
  const out = new Map<string, QueuedResume>();
  for (const cmd of pending) {
    if (cmd.command !== "resume_session" || !cmd.target_device_id || !cmd.args) continue;
    let conversationId: unknown;
    try { conversationId = JSON.parse(cmd.args).conversation_id; } catch { continue; }
    if (typeof conversationId !== "string" || out.has(conversationId)) continue;
    out.set(conversationId, { device_id: cmd.target_device_id, queued_at: cmd.created_at ?? cmd._creationTime, picked_up_at: cmd.claimed_at ?? null });
  }
  return out;
}
