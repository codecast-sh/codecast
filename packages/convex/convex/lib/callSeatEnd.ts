// Ending a person's seat in a running call when what let them in ends: a team
// membership, a private channel. A leaf, so ending a membership does not load
// calls.ts. The seat row goes in the same transaction; the media server is
// told right after (callMediaGrants.putOutMember), since nothing else ever takes a
// connected client out of the room.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

export async function endCallSeats(ctx: { db: any; scheduler: any }, userId: Id<"users">, which: (seat: Pick<Doc<"call_members">, "room_key" | "team_id">) => boolean): Promise<void> {
  const seats: Doc<"call_members">[] = await ctx.db.query("call_members").withIndex("by_user", (q: any) => q.eq("user_id", userId)).collect();
  const grants: Doc<"call_media_grants">[] = await ctx.db.query("call_media_grants")
    .withIndex("by_user_room", (q: any) => q.eq("user_id", userId)).collect();
  const rooms = new Set<string>();
  for (const seat of [...seats, ...grants]) {
    if (!which(seat)) continue;
    await ctx.db.delete(seat._id);
    rooms.add(seat.room_key);
  }
  for (const room_key of rooms) await scheduleMediaRemoval(ctx, userId, room_key);
}

export async function scheduleMediaRemoval(ctx: { scheduler: any }, userId: Id<"users">, room_key: string): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.callMediaGrants.putOutMember, { room_key, user_id: userId, tail: 0 });
}

/** The person's own seat in a room, or null. One whose person may no longer be there (`stands`: callRooms.seatStands,
 *  passed in to keep this a leaf) is ended here. */
export async function standingSeat(ctx: { db: any; scheduler: any }, userId: Id<"users">, roomKey: string, stands: (ctx: any, seat: Doc<"call_members">) => Promise<boolean>): Promise<Doc<"call_members"> | null> {
  const row: Doc<"call_members"> | null = await ctx.db.query("call_members")
    .withIndex("by_user_room", (q: any) => q.eq("user_id", userId).eq("room_key", roomKey)).unique();
  if (!row || (await stands(ctx, row))) return row;
  await endCallSeats(ctx, userId, (seat) => seat.room_key === roomKey);
  return null;
}

export const MEMBER_TOKEN_SECONDS = 15 * 60;

/** Serialize issuance with membership removal even when joinRoom hasn't run or prewarm declined to create a row. A new id
 *  fences old cleanup. */
export async function issueMediaGrant(ctx: { db: any; scheduler: any }, userId: Id<"users">, roomKey: string, teamId: Id<"teams">): Promise<void> {
  const prior = await ctx.db.query("call_media_grants")
    .withIndex("by_user_room", (q: any) => q.eq("user_id", userId).eq("room_key", roomKey)).unique();
  if (prior) await ctx.db.delete(prior._id);
  const grant_id = await ctx.db.insert("call_media_grants", { user_id: userId, room_key: roomKey, team_id: teamId });
  await ctx.scheduler.runAfter((MEMBER_TOKEN_SECONDS + 60) * 1000, internal.callMediaGrants.checkMediaGrant, { grant_id });
}
