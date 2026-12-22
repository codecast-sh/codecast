// The evidence that a temporary session's agent is mid-turn on a machine that has gone quiet. A laptop closed mid-turn stops
// beating without saying it finished, so its managed_sessions row, with the last status, is all the backend knows (agentIsRunning
// reads it). The dead-session reaper (managedSessions.reapStaleManagedSessions) deletes every row an hour after its last beat,
// which would erase that evidence and let the session expire, be killed and be deleted under a turn that may still be running.
// So the reaper keeps such a row for as long as its session is a temporary one in phase active, expired or deleting, and its
// machine has not reported since. The hold ends only after the machine has been back long enough for its sessions to say so: the
// device beat (users.daemonHeartbeat) and the session flush are separate 30s timers, so a machine that wakes reports on its device
// row before its sessions do, and a daemon that resumes slowly (a catch-up sync after sleep) later still. The first sight of the
// device back is recorded on the session's row (device_back_at), and the hold ends when the machine has kept beating for
// RETURN_WAIT_MS since then and the row has not. A row that beats clears the record, and a machine that goes quiet again clears
// it too, so the wait starts over. A row still showing a turn after the wait is a process that is gone. A leaf.
import { HEARTBEAT_ALIVE_MS, ACTIVE_AGENT_STATUSES } from "@codecast/shared/contracts";
import { temporaryRowOf } from "./accessKeys";

type Ctx = { db: any };

/** How often the sweep that expires and deletes temporary sessions runs (crons.ts, "temporary session sweep"). */
export const TEMPORARY_SWEEP_MS = 5 * 60_000;

/** How long a machine must have been back, beating, with its session's row silent, before that row stops holding the turn.
 *  The session flush lands within one flush interval (30s) of the daemon being up, and every other reader of this row calls it dead
 *  after one alive window (HEARTBEAT_ALIVE_MS, 120s) without a write. The device is only looked at when a sweep runs, so the wait
 *  is longer than two sweep intervals: a sweep in between has to see the device beating, and a laptop that woke briefly at one
 *  sweep and again just before a later one, with no session flush either time, has its record cleared by the sweep that found it
 *  asleep in between instead of counting as back the whole time. Eleven minutes. */
export const RETURN_WAIT_MS = 2 * TEMPORARY_SWEEP_MS + 60_000;

/** A status that holds a session as busy whatever the age of its heartbeat (lib/temporarySessions agentIsRunning). */
export const holdsTurn = (status: string | undefined): boolean => status === "permission_blocked" || (!!status && ACTIVE_AGENT_STATUSES.has(status));

type Conv = { _id?: unknown; user_id?: unknown; owner_device_id?: string } | null;

/** The machine's device row, when it is beating now and has beaten since `beat`, the row's last heartbeat, by more than the alive
 *  window. Null for a session with no machine on record (a legacy or hosted row), a machine never seen, one that has not reported
 *  since the row's last beat and one that has gone quiet again. */
async function deviceBackSince(ctx: Ctx, conv: Conv, beat: number | undefined, now: number): Promise<{ last_seen: number } | null> {
  if (!conv?.owner_device_id) return null;
  const device = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", conv.user_id).eq("device_id", conv.owner_device_id)).first();
  if (!device || !(device.last_seen > (beat ?? 0) + HEARTBEAT_ALIVE_MS) || now - device.last_seen >= HEARTBEAT_ALIVE_MS) return null;
  return device;
}

/** The session's own machine has been back since `beat` long enough that its row would have beaten had its agent lived: the sweep
 *  that first sees the device beating after the row's last beat records the time, and the answer is true only RETURN_WAIT_MS later
 *  (the record is made in the temporary row, so a caller that is no mutation never reaches it). A device that is quiet, never seen
 *  or has no beat after the row's clears the record and answers false. */
export async function machineReportedSince(ctx: Ctx, conv: Conv, beat: number | undefined, now: number = Date.now()): Promise<boolean> {
  const mark = conv?._id ? await temporaryRowOf(ctx, conv._id) : null;
  const device = await deviceBackSince(ctx, conv, beat, now);
  if (!device) {
    if (mark?.device_back_at !== undefined) await ctx.db.patch(mark._id, { device_back_at: undefined });
    return false;
  }
  // A record older than the row's last beat is from before it beat: the wait is over a row that was silent, and this one spoke.
  if (!mark || mark.device_back_at === undefined || mark.device_back_at <= (beat ?? 0)) {
    if (mark) await ctx.db.patch(mark._id, { device_back_at: now });
    return !mark;
  }
  return now - mark.device_back_at >= RETURN_WAIT_MS;
}

/** The managed_sessions row holds the turn now: its status says a turn is on, and either it still beats, belongs to a hosted
 *  conversation (the backend's own row), or its machine has not been back for the wait since its last beat. */
export async function holdsTurnNow(ctx: Ctx, conv: Conv, row: { agent_status?: string; last_heartbeat?: number; hosted?: boolean }, now: number): Promise<boolean> {
  if (!holdsTurn(row.agent_status)) return false;
  if (row.hosted !== undefined) return true;
  if (now - (row.last_heartbeat ?? 0) < HEARTBEAT_ALIVE_MS) {
    // The row beats again: whatever was recorded of the machine's return is over, and a later silence starts a new wait.
    const mark = conv?._id ? await temporaryRowOf(ctx, conv._id) : null;
    if (mark?.device_back_at !== undefined) await ctx.db.patch(mark._id, { device_back_at: undefined });
    return true;
  }
  return !(await machineReportedSince(ctx, conv, row.last_heartbeat, now));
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
