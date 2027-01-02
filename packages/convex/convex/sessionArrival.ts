// What becomes of a session that is on its way to another machine (lib/moveOrder.ts holds the rules): the look at a machine
// that has not confirmed its agent ended, and the way back for a session the new machine cannot bring up.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { performReparentSessionToDevice } from "./devices";
import { internalMutation, mutation } from "./functions";
import { endMoveWait, MOVE_HAND_BACK_MS, MOVE_WAIT_CHECK_MS, MOVE_WAIT_MAX_MS, stoppedSince } from "./lib/moveOrder";
import { getAuthenticatedUserId } from "./pendingMessages";

const deviceRow = (ctx: any, userId: any, deviceId: string): Promise<Doc<"devices"> | null> =>
  ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();

const labelOf = (d: Doc<"devices"> | null, deviceId: string) => d?.label || deviceId;

export const checkMoveWait = internalMutation({
  args: { conversation_id: v.id("conversations"), release: v.id("daemon_commands") },
  handler: async (ctx, { conversation_id, release }): Promise<void> => {
    const conv = await ctx.db.get(conversation_id);
    const wait = conv?.move_wait;
    if (!conv || !wait || wait.release !== release) return;
    const command = await ctx.db.get(release);
    const now = Date.now();
    const left = conv.left_places?.find((p) => p.device_id === wait.from_device);
    const machine = left ? await deviceRow(ctx, left.user_id, wait.from_device) : null;
    const gone = !machine || now - machine.last_seen >= DEVICE_ONLINE_MS;
    if (stoppedSince(conv, wait.at) || !command || command.executed_at || gone || now - wait.at >= MOVE_WAIT_MAX_MS) return endMoveWait(ctx, conv);
    if (now - wait.at >= MOVE_HAND_BACK_MS && !command.claimed_at && !wait.handed_back) {
      try {
        // In a transaction of its own, so a refused way back leaves nothing behind.
        await ctx.runMutation(internal.sessionArrival.returnSession, { as: left!.user_id, conversation_id, device_id: wait.from_device, why: `${labelOf(machine, wait.from_device)} did not confirm that it stopped there`, never_left: true });
        return;
      } catch (e) {
        console.error(`[sessionArrival] ${conversation_id} stays: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    await ctx.scheduler.runAfter(MOVE_WAIT_CHECK_MS, internal.sessionArrival.checkMoveWait, { conversation_id, release });
  },
});

/** Back to a machine the session left. `as`: whose word it goes on, held to the rules of any move by that person. */
export const returnSession = internalMutation({
  args: { as: v.id("users"), conversation_id: v.id("conversations"), device_id: v.string(), why: v.string(), never_left: v.optional(v.boolean()) },
  handler: async (ctx, { as, conversation_id, device_id, why, never_left }): Promise<void> => {
    await performReparentSessionToDevice(ctx, as, { session_id: String(conversation_id), device_id }, { why, handedBack: true, neverLeft: never_left });
  },
});

/**
 * The machine a session moved to could not bring it up. While the one it left is up, the session goes back there, where
 * its transcript is, instead of going on as a blank one. Answers whether it did. Asked by the resume that is failing
 * (`command_id`), for the move that sent it, and on the word of the account that runs it now: another person's machine
 * takes it only when they share that machine.
 */
export const handBack = mutation({
  args: { api_token: v.optional(v.string()), conversation_id: v.id("conversations"), device_id: v.string(), command_id: v.id("daemon_commands") },
  handler: async (ctx, args): Promise<{ handed_back: boolean; to?: string }> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || String(conv.user_id) !== String(userId) || conv.owner_device_id !== args.device_id) return { handed_back: false };
    const command = await ctx.db.get(args.command_id);
    if (!command || command.command !== "resume_session" || command.executed_at || command.held_for_move || command.user_id !== userId || command.target_device_id !== args.device_id) return { handed_back: false };
    const sent = JSON.parse(command.args || "{}");
    if (sent.moved !== true || sent.conversation_id !== conv._id || stoppedSince(conv, command.created_at)) return { handed_back: false };
    const place = conv.left_places?.[0];
    const machine = place ? await deviceRow(ctx, place.user_id, place.device_id) : null;
    if (!place || !machine || Date.now() - machine.last_seen >= DEVICE_ONLINE_MS) return { handed_back: false };
    try {
      await ctx.runMutation(internal.sessionArrival.returnSession, { as: userId, conversation_id: conv._id, device_id: place.device_id, why: `${labelOf(await deviceRow(ctx, userId, args.device_id), args.device_id)} could not bring it up` });
    } catch (e) {
      console.error(`[sessionArrival] ${conv._id} not handed back: ${e instanceof Error ? e.message : String(e)}`);
      return { handed_back: false };
    }
    return { handed_back: true, to: labelOf(machine, place.device_id) };
  },
});
