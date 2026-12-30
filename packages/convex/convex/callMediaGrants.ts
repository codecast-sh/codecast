// A person's place on the media server, once their token is minted (calls.authForToken) and once their seat ends
// (lib/callSeatEnd.ts): the server trusts the token alone, so nothing but these checks takes a connected client out.
// Guests have their own walk of the roster (callGuests.enforceGuestRoster).
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { liveMembers, liveSeat } from "./callRooms";
import { idleLiveTranscriptsForRoom } from "./transcripts";
import { listParticipants, livekitConfigFromEnv, putOutOfRoom } from "./lib/livekitServer";
import { GUEST_ROSTER_TAIL_MS } from "./lib/callGuestAdmission";

// JWT expiry prevents new joins but does not disconnect an existing participant.
// Forget only this issuance, after expiry and a confirmed absence from LiveKit.
export const forgetMediaGrant = internalMutation({
  args: { grant_id: v.id("call_media_grants") },
  handler: async (ctx, { grant_id }) => {
    if (await ctx.db.get(grant_id)) await ctx.db.delete(grant_id);
  },
});

export const mediaGrant = internalQuery({
  args: { grant_id: v.id("call_media_grants") },
  handler: async (ctx, { grant_id }): Promise<Doc<"call_media_grants"> | null> => ctx.db.get(grant_id),
});

export const checkMediaGrant = internalAction({
  args: { grant_id: v.id("call_media_grants") },
  handler: async (ctx, args): Promise<void> => {
    const grant: Doc<"call_media_grants"> | null = await ctx.runQuery(internal.callMediaGrants.mediaGrant, args);
    if (!grant) return;
    const cfg = livekitConfigFromEnv();
    if (!cfg) return;
    try {
      const roster = await listParticipants(cfg, grant.room_key);
      if (!roster.some((p) => p.identity === String(grant.user_id))) {
        await ctx.runMutation(internal.callMediaGrants.forgetMediaGrant, { grant_id: args.grant_id });
        return;
      }
    } catch (err) {
      console.warn(`[callMediaGrants] media grant check failed for ${grant.room_key}:`, err);
    }
    await ctx.scheduler.runAfter(15 * 60_000, internal.callMediaGrants.checkMediaGrant, args);
  },
});

/** Put a person whose seat ended (lib/callSeatEnd) out of the media room, now
 *  and down the same tail a guest gets: the token their client holds still
 *  connects. Somebody seated again was let back in and is left alone. */
export const putOutMember = internalAction({
  args: { room_key: v.string(), user_id: v.id("users"), tail: v.number() },
  handler: async (ctx, args): Promise<void> => {
    // Arm the next check before contacting LiveKit. Even a timed-out action
    // must leave a retry behind. Once the token has expired, keep the last
    // backoff until removal (including not_found) or readmission is confirmed.
    const next = GUEST_ROSTER_TAIL_MS[args.tail];
    const retry = await ctx.scheduler.runAfter(
      next ?? GUEST_ROSTER_TAIL_MS[GUEST_ROSTER_TAIL_MS.length - 1],
      internal.callMediaGrants.putOutMember,
      { ...args, tail: next === undefined ? args.tail : args.tail + 1 },
    );
    const seated: boolean = await ctx.runMutation(internal.callMediaGrants.afterSeatEnded, { room_key: args.room_key, user_id: args.user_id });
    if (seated) return ctx.scheduler.cancel(retry);
    const cfg = livekitConfigFromEnv();
    if (!cfg) return;
    try {
      await putOutOfRoom(cfg, args.room_key, String(args.user_id));
    } catch (err) {
      console.warn(`[callMediaGrants] could not put a member out of ${args.room_key}:`, err);
      return;
    }
    if (next === undefined) await ctx.scheduler.cancel(retry);
  },
});

/** Whether the person holds a seat again; a room their leaving emptied starts its grace, as after any leave. */
export const afterSeatEnded = internalMutation({
  args: { room_key: v.string(), user_id: v.id("users") },
  handler: async (ctx, args): Promise<boolean> => {
    // Removal atomically deleted the old grant. A new one means the person
    // was readmitted, even if they're only prewarming again.
    if (await ctx.db.query("call_media_grants")
      .withIndex("by_user_room", (q) => q.eq("user_id", args.user_id).eq("room_key", args.room_key)).first()) return true;
    if (await liveSeat(ctx, args.user_id, args.room_key)) return true;
    const seated = await ctx.db.query("call_members").withIndex("by_room", (q: any) => q.eq("room_key", args.room_key)).collect();
    if (liveMembers(seated, Date.now()).length === 0) await idleLiveTranscriptsForRoom(ctx, args.room_key, Date.now());
    return false;
  },
});
