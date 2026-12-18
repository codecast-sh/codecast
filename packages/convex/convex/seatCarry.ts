// A role's seat handing its work to the session that takes the seat
// (orgRoles.reseatRole, which a fresh restart, `cast role adopt` and a
// handoff from the seat all go through), and the queued turns that move with it.
import type { Id } from "./_generated/dataModel";
import { applyReactivate, patchTask, refreshArmedTriggerKind } from "./agentTasks";
import { clearHasPendingIfQuiet } from "./pendingMessages";
import { byQueueOrder, queueOrder } from "./lib/sessionQueue";
import { isLiveTrigger } from "./lib/orgRoutine";
import { isBootstrapPrompt } from "@codecast/shared/contracts";

/** The turns a session has not taken yet: sent and waiting, or parked. */
export async function queuedTurnsOf(ctx: any, conversationId: Id<"conversations">): Promise<any[]> {
  const rows: any[] = [];
  for (const status of ["pending", "held"] as const) {
    rows.push(...await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).collect());
  }
  return rows.sort(byQueueOrder);
}

/** A trigger a role's own fault stopped (failed slots, or completed with a
 *  killed session) rather than a person's cancel. */
const faultStopped = (t: any) => t.status === "failed" || (t.status === "completed" && !!t.canceled_on_kill_at);

// A fresh restart's old seat hands its work to the new one before the role's
// routines arm there, so they find their own rows instead of arming new ones.
// Every live trigger the old seat armed (inline, its runs posting back, or a
// --spawn whose runs report to it) points at the new seat. The role's own
// check, agenda, inbox look and event triggers move in whatever state they
// stand: one the person cancelled stays cancelled, one they paused stays
// paused, one a fault stopped comes back armed (S25). Its queued turns, a
// person's parked message included, wait behind the new seat's opening; an
// opening the old seat never took is the new one's twin and stays. A turn
// typed into the old pane or failed there goes with the kill, and finished
// triggers stay on the old thread.
export async function carrySeat(ctx: any, role: any, fromId: Id<"conversations">, to: any): Promise<void> {
  const from = String(fromId);
  const repoint = (t: any) => ({
    ...(String(t.originating_conversation_id ?? "") === from ? { originating_conversation_id: to._id } : {}),
    ...(String(t.target_conversation_id ?? "") === from ? { target_conversation_id: to._id } : {}),
    ...(String(t.created_by_conversation_id ?? "") === from ? { created_by_conversation_id: to._id } : {}),
  });
  const inline: any[] = await ctx.db.query("agent_tasks").withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", fromId)).collect();
  for (const trigger of inline) {
    const rolesOwn = String(trigger.role_id ?? "") === String(role._id) && trigger.status !== "cancelled";
    if (!isLiveTrigger(trigger) && !rolesOwn) continue;
    await patchTask(ctx, trigger, repoint(trigger));
    if (rolesOwn && faultStopped(trigger)) await applyReactivate(ctx, (await ctx.db.get(trigger._id))!);
  }
  const spawned: any[] = await ctx.db.query("agent_tasks").withIndex("by_created_by_conversation", (q: any) => q.eq("created_by_conversation_id", fromId)).collect();
  for (const trigger of spawned) if (isLiveTrigger(trigger)) await patchTask(ctx, trigger, repoint(trigger));
  await refreshArmedTriggerKind(ctx, to._id);

  const queued = (await queuedTurnsOf(ctx, fromId)).filter((row) => !isBootstrapPrompt(row.content));
  if (!queued.length) return;
  const ahead: any[] = await ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", to._id)).collect();
  const after = Math.max(Date.now(), ...ahead.map(queueOrder)) + 1;
  for (const [i, row] of queued.entries()) {
    await ctx.db.patch(row._id, { conversation_id: to._id, owner_user_id: to.user_id, kill_generation: to.pending_kill_generation ?? 0, queue_at: after + i, moved_from_conversation_id: row.moved_from_conversation_id ?? fromId });
  }
  if (queued.some((row) => row.status === "pending")) await ctx.db.patch(to._id, { has_pending_messages: true });
  await clearHasPendingIfQuiet(ctx, fromId);
}
