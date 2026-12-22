// The evidence that a temporary session's agent is mid-turn on a machine that has gone quiet. A laptop closed mid-turn stops
// beating without saying it finished, so its managed_sessions row, with the last status, is all the backend knows (agentIsRunning
// reads it). The dead-session reaper (managedSessions.reapStaleManagedSessions) deletes every row an hour after its last beat,
// which would erase that evidence and let the session expire, be killed and be deleted under a turn that may still be running.
// So the reaper keeps such a row for as long as its session is a temporary one in phase active, expired or deleting, and its
// machine has not reported since. The hold ends when the machine does: the daemon's beat stamps its device row (users.daemonHeartbeat),
// and a device that beat after the row's last beat, by more than the alive window, has had its chance to say the turn went on.
// A row it still shows as working is then a process that is gone, and no longer holds. A leaf.
import { HEARTBEAT_ALIVE_MS, ACTIVE_AGENT_STATUSES } from "@codecast/shared/contracts";
import { temporaryRowOf } from "./accessKeys";

type Ctx = { db: any };

/** A status that holds a session as busy whatever the age of its heartbeat (lib/temporarySessions agentIsRunning). */
export const holdsTurn = (status: string | undefined): boolean => status === "permission_blocked" || (!!status && ACTIVE_AGENT_STATUSES.has(status));

/** The session's own machine has reported since `beat`, the row's last heartbeat, by more than the alive window. A session with no
 *  machine on record (a legacy or hosted row) has none to wait for, so it is never said to have reported. */
export async function machineReportedSince(ctx: Ctx, conv: { user_id?: unknown; owner_device_id?: string } | null, beat: number | undefined): Promise<boolean> {
  if (!conv?.owner_device_id) return false;
  const device = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id)).first();
  return !!device && device.last_seen > (beat ?? 0) + HEARTBEAT_ALIVE_MS;
}

/** The managed_sessions row holds the turn now: its status says a turn is on, and either it still beats, belongs to a hosted
 *  conversation (the backend's own row), or its machine has not reported since its last beat. */
export async function holdsTurnNow(ctx: Ctx, conv: { user_id?: unknown; owner_device_id?: string } | null, row: { agent_status?: string; last_heartbeat?: number; hosted?: boolean }, now: number): Promise<boolean> {
  if (!holdsTurn(row.agent_status)) return false;
  if (row.hosted !== undefined || now - (row.last_heartbeat ?? 0) < HEARTBEAT_ALIVE_MS) return true;
  return !(await machineReportedSince(ctx, conv, row.last_heartbeat));
}

/** The rows the reaper may delete: the given ones less those that hold a turn of a temporary session whose rows may still go. */
export async function reapableRows<T extends { agent_status?: string; conversation_id?: unknown; last_heartbeat?: number; hosted?: boolean }>(ctx: Ctx, rows: ReadonlyArray<T>, now: number = Date.now()): Promise<T[]> {
  const out: T[] = [];
  for (const s of rows) {
    const held = holdsTurn(s.agent_status) && s.conversation_id ? await temporaryRowOf(ctx, s.conversation_id) : null;
    if (!held || held.phase === "permanent" || !(await holdsTurnNow(ctx, await ctx.db.get(s.conversation_id), s, now))) out.push(s);
  }
  return out;
}
