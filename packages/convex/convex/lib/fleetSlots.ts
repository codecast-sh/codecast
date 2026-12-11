// A subagent's running slot (schema subagent_slots, subagentFleet.ts). A leaf,
// so the work queue can restart a worker's start window without importing the
// fleet, which imports the work queue through devices.
import type { Id } from "../_generated/dataModel";

/** A worker's running slot row, or null when it holds none (or holds a legacy one on its conversation row). */
export async function runningSlotOf(ctx: { db: any }, conversationId: Id<"conversations">): Promise<any | null> {
  return ctx.db.query("subagent_slots").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).first();
}

/** Where a worker stands in the fleet: holding a slot, waiting for one, or neither. */
export async function fleetSlotOf(ctx: { db: any }, conv: any): Promise<"running" | "queued" | null> {
  if (conv?.subagent_slot) return conv.subagent_slot;
  return conv && (await runningSlotOf(ctx, conv._id)) ? "running" : null;
}

/** A started worker's start window opens now (its start left the work queue). */
export async function restartSlotClock(ctx: { db: any }, conv: any, now: number): Promise<void> {
  const slot = await runningSlotOf(ctx, conv._id);
  if (slot) await ctx.db.patch(slot._id, { at: now });
  else if (conv.subagent_slot === "running") await ctx.db.patch(conv._id, { subagent_slot_at: now });
}
