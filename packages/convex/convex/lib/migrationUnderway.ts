// Whether a move that has begun still fits its session and its machines.
import type { Id } from "../_generated/dataModel";
import { moveRefusalAmong } from "./machineChange";
import { TERMINAL_STATUSES } from "./sessionMigrationPlan";

/** Whether a move to the cloud sends the copy that runs: its executor is the session's machine, or no machine owns it. */
export function sentFromOwner(row: any, conv: any): boolean {
  return row.direction !== "to_cloud" || !conv?.owner_device_id || conv.owner_device_id === row.executor_device_id;
}

/** Why a move that has begun no longer fits its session, or null: the session went to another machine. The mover stops
 *  and copies what it was told at the begin, which is then neither the running copy nor a machine anything asked about.
 *  A session no machine owned is sent from the executor's copy, so that machine taking it changes nothing. */
export function sourceChanged(row: any, conv: any): string | null {
  if (row.status === "queued" || row.status === "resuming" || TERMINAL_STATUSES.has(row.status)) return null;
  const owner: string | undefined = conv?.owner_device_id;
  const same = row.direction === "to_cloud" ? sentFromOwner(row, conv) : !row.from_device_id || owner === row.from_device_id;
  return same ? null : "it has changed machine since this move began";
}

/** The machines a row's move is between and the one that sends it, as moveRefusalAmong asks for them. */
export const endsOf = (row: any, conv: any) => ({ from: conv?.owner_device_id ?? row.from_device_id, to: row.to_device_id, by: row.executor_device_id });

/** Why a move that has begun may not go on, or null: its session is elsewhere, or a machine it needs is held now. A turn
 *  can take ten minutes to end, so either can come after the begin; both are asked again before the agent is stopped and
 *  before anything is copied. */
export async function heldNow(ctx: { db: any }, userId: Id<"users">, row: any, conv: any): Promise<string | null> {
  const changed = sourceChanged(row, conv);
  if (changed) return changed;
  return moveRefusalAmong(await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect(), endsOf(row, conv));
}
