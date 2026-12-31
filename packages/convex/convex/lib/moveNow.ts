// "Move now": a person ends a move's wait for the running turn. The press is
// kept as the attempt it was made on, never as a new wait on the batch, so
// "Try again" after a failure waits for the turn as the first try did.
import { WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import type { Id } from "../_generated/dataModel";
import { batchRowsOf, loadBatch } from "./migrationReissue";

/** How long a row's attempt waits for the turn, and whether it may cut it then. */
export function turnWaitOf(
  batch: { wait_for_idle_ms: number; interrupt_on_timeout?: boolean; move_now_attempt?: number },
  row: { attempt: number },
): { wait_for_idle_ms: number; interrupt_on_timeout: boolean } {
  if (batch.move_now_attempt !== undefined && batch.move_now_attempt === row.attempt) return { wait_for_idle_ms: 0, interrupt_on_timeout: true };
  return { wait_for_idle_ms: batch.wait_for_idle_ms, interrupt_on_timeout: batch.interrupt_on_timeout ?? true };
}

/**
 * The runner reads the shortened wait on its next poll (sessionFacts),
 * interrupts the turn, and the destination carries it on. Only a move of one
 * session, while `attempt` waits for its turn: a press on a banner that has
 * gone stale changes nothing, and a resource offload promised never to cut a
 * turn. A runner from before Move now never rereads its wait, so the press is
 * refused rather than accepted and ignored.
 */
export async function performMoveNow(ctx: { db: any }, userId: Id<"users">, batchId: string, attempt: number, now = Date.now()): Promise<{ ok: true }> {
  const batch = await loadBatch(ctx, userId, batchId);
  if (!batch) throw new Error("no such batch");
  if (batch.cancelled_at) throw new Error("this move was cancelled");
  const rows = await batchRowsOf(ctx, batchId);
  if (batch.resource_offload || rows.length !== 1) throw new Error("only the move of a single session can skip the wait");
  const [row] = rows;
  if (row.attempt !== attempt || row.status !== "waiting_idle" || !row.stage?.startsWith(WAITING_FOR_TURN)) throw new Error("this move is no longer waiting for the turn");
  if (!row.rereads_wait) throw new Error("update codecast on the machine running this move to skip the wait");
  await ctx.db.patch(batch._id, { move_now_attempt: attempt, updated_at: now });
  return { ok: true };
}
