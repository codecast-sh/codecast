import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";

/**
 * A resume waiting for the machine a session now belongs to: a `cast migrate
 * move` (or the web's Run on this device) whose destination has not run it yet.
 * `cast sessions <id>` shows it, so a move that is only queued never reads as
 * one that failed. Past the command TTL nothing runs it, so it is not queued.
 *
 * Read for rows named by id only: the read covers the user's command queue, so
 * a subscription holding it re-runs on every daemon command.
 */
export type QueuedResumeRow = { machine: string; queued_at: string; picked_up: boolean };

export async function queuedResumeFor(
  ctx: { db: any },
  conv: { _id: any; user_id: any; owner_device_id?: string },
  now = Date.now(),
): Promise<QueuedResumeRow | undefined> {
  const device = conv.owner_device_id;
  if (!device) return undefined;
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) =>
      q.eq("user_id", conv.user_id).eq("executed_at", undefined).gte("_creationTime", now - DAEMON_COMMAND_TTL_MS))
    .order("desc")
    .take(200);
  const id = conv._id.toString();
  const cmd = pending.find((c: any) => c.command === "resume_session" && c.target_device_id === device && conversationOf(c.args) === id);
  if (!cmd) return undefined;
  const label = (await ctx.db.query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", device)).first())?.label;
  return { machine: label ?? device.slice(0, 8), queued_at: new Date(cmd.created_at ?? cmd._creationTime).toISOString(), picked_up: cmd.claimed_at != null };
}

function conversationOf(args: string | undefined): string | undefined {
  try { return args ? JSON.parse(args).conversation_id : undefined; } catch { return undefined; }
}
