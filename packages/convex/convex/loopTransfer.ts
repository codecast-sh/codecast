import { isClosedSession } from "@codecast/shared/contracts";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation } from "./functions";
import { enqueuePendingMessage, getAuthenticatedUserId } from "./pendingMessages";

// The daemon probes before stopping a host. Only after the original timer is
// gone does it submit the durable handoff. A repeated submission can schedule
// another check, but the transaction below consumes an arm only once.
const loopTicket = {
  conversation_id: v.id("conversations"), session_id: v.string(), device_id: v.string(),
  armed_at: v.number(), wakeup_at: v.number(), prompt: v.string(),
};
type LoopTicket = { session_id: string; device_id: string; armed_at: number; wakeup_at: number; prompt: string };
function currentLoop(conv: Doc<"conversations">, ticket: LoopTicket) {
  const loop = conv.loop_state;
  return conv.agent_type === "claude_code" && conv.session_id === ticket.session_id &&
    conv.owner_device_id === ticket.device_id && !conv.inbox_killed_at && !conv.ended_at &&
    !isClosedSession(conv) && loop?.status === "armed" && loop.armed_at === ticket.armed_at &&
    loop.wakeup_at === ticket.wakeup_at && loop.prompt === ticket.prompt && ticket.prompt.trim() ? loop : null;
}

export const transferLoop = mutation({
  args: { ...loopTicket, probe: v.boolean(), api_token: v.optional(v.string()) },
  handler: async (ctx, { api_token, probe, ...ticket }): Promise<"stale" | "ready" | "scheduled"> => {
    const user = await getAuthenticatedUserId(ctx, api_token);
    if (!user) throw new Error("Not authenticated");
    const conv = await ctx.db.get(ticket.conversation_id);
    if (!conv || conv.user_id !== user || !currentLoop(conv, ticket)) return "stale";
    if (probe) return "ready";
    await ctx.scheduler.runAt(Math.max(Date.now(), ticket.wakeup_at), internal.loopTransfer.fireTransferredLoop, ticket);
    return "scheduled";
  },
});

export const fireTransferredLoop = internalMutation({
  args: loopTicket,
  handler: async (ctx, ticket) => {
    const conv = await ctx.db.get(ticket.conversation_id);
    if (!conv) return;
    const loop = currentLoop(conv, ticket);
    if (!loop || Date.now() < loop.wakeup_at) return;
    await enqueuePendingMessage(ctx, conv, conv.user_id, {
      origin: "scheduler", content: ticket.prompt,
      client_id: `parked-loop-${ticket.session_id}-${loop.armed_at}`,
    });
    const now = Date.now();
    await ctx.db.patch(conv._id, { loop_state: { ...loop, status: "waking", event_at: now, fired_at: now } });
  },
});
