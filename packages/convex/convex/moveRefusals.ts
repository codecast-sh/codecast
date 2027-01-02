// Whether a session may change machine, asked by the CLI before it wakes, copies or writes anything. The rule is
// lib/machineChange, and the function that then changes the machine asks it again.
import { v } from "convex/values";
import { isOffReservation } from "@codecast/shared/contracts";
import { query } from "./functions";
import { getAuthenticatedUserId } from "./permissions";
import { arriveRefusal, copyRefusalBetween, holdRowOf, leaveRefusal, machineHold, moveRefusalTo } from "./lib/machineChange";
import { placeRefusal, recordsHoldOn } from "./lib/recordsMachine";
import { ownDevice } from "./lib/ownDevice";
import { templateMoveRefusal } from "./lib/templateHost";
import { checkConversationAccess } from "./privacy";

/** Why `cast remote` may not copy this session's files between these machines, or null. Asked before the copy; the change of owner checks again. */
export const copyRefusal = query({
  args: { api_token: v.optional(v.string()), session_id: v.string(), from_device_ids: v.array(v.string()), to_device_ids: v.array(v.string()) },
  handler: async (ctx, args): Promise<string | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db
      .query("conversations")
      .withIndex("by_session_id", (q: any) => q.eq("session_id", args.session_id))
      .filter((q: any) => q.eq(q.field("user_id"), userId))
      .first();
    return await copyRefusalBetween(ctx, userId, conv, args.from_device_ids, args.to_device_ids);
  },
});

/** Why `cast cloud start` may not place this session on one of these machines, or null: placeRefusal, which the placement
 *  asks again at its end, for the session as it is now. A host known by several ids may be any of them. `from_device_id`
 *  is the machine that runs the start and sends its checkout there. */
export const placementRefusal = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.id("conversations"), device_ids: v.array(v.string()), from_device_id: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("not your conversation");
    // Preparing a start is new work for the machine that sends its checkout.
    const sender = leaveRefusal(await machineHold(ctx, userId, args.from_device_id)) ?? await recordsHoldOn(ctx, userId, args.from_device_id);
    if (sender) return sender;
    for (const id of new Set(args.device_ids)) {
      const refusal = await placeRefusal(ctx, conv, id);
      if (refusal) return refusal;
    }
    return null;
  },
});

/** Why `cast resume` may not run this session on that machine, or null. Asked before it writes a transcript there; the
 *  change of owner (moveSessionToDevice) gives the same two answers again, but only for a session the caller runs. One
 *  another account runs (assigned to the caller, say) can be resumed without changing owner, so this is where its hold is
 *  read: the machine it is on under the account that runs it, the other under the caller's. A caller who may not read
 *  the session is not told that machine's name. */
export const resumeRefusal = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.id("conversations"), device_id: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.owner_device_id === args.device_id) return null;
    const here = await ownDevice(ctx, userId, args.device_id);
    if (conv.user_id.toString() === userId.toString()) return await templateMoveRefusal(ctx, conv, args.device_id) ?? await moveRefusalTo(ctx, conv, here);
    if ((await checkConversationAccess(ctx, userId, conv as any)) !== "denied") return await moveRefusalTo(ctx, conv, here);
    const there = await machineHold(ctx, conv.user_id, conv.owner_device_id);
    // Which hold it is, and not the words its person wrote on it.
    return leaveRefusal(there && { reserved_for: isOffReservation(there) ? "off" : undefined }) ?? arriveRefusal(await holdRowOf(ctx, here));
  },
});
