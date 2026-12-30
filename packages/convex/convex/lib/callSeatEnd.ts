// Ending a person's seat in a running call when what let them in ends: a team
// membership, a private channel. A leaf, so ending a membership does not load
// calls.ts. The seat row goes in the same transaction; the media server is
// told right after (callGuests.putOutMember), since nothing else ever takes a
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
  for (const room_key of rooms) await ctx.scheduler.runAfter(0, internal.callGuests.putOutMember, { room_key, user_id: userId, tail: 0 });
}
