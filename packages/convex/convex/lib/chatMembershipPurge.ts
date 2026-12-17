// Dropping a person's chat state in one team when they leave it. A leaf, so
// ending a membership (lib/teamMembershipEnd) does not load chat.ts.
import type { MutationCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { purgeUserTeam } from "../threadReads";

// Leaving a team leaves chat. Membership is the only gate chat has, so the moment
// it goes the rows that outlive it have to go too:
//
//  - `chat_reads`, which is both the badge state and the "a channel I am in"
//    signal. A stale row would keep a departed member's unread counts alive and
//    would re-appear as a joined channel if they were ever added back.
//  - `entity_subscriptions` for those channels, so no fan-out can ever pick them
//    up again.
//  - The unread `notifications` themselves. Each one stores the message's own
//    preview text, and the bell never re-checks channel access at read time, so
//    an unopened bell entry is the team's text sitting in an ex-member's app.
//  - Anything still queued for their phone, because a push that was fair when it
//    was written would deliver a team's message text minutes after they lost
//    access to it.
//
// Called from BOTH removal paths: `teams.removeMember` and
// `teams.removeFromTeam` (the self-leave path). They are two mutations, so this
// has to be wired into each one.
export async function purgeChatMembership(
  ctx: MutationCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
): Promise<{
  reads: number; subscriptions: number; notifications: number; pushes: number;
}> {
  const reads = await ctx.db
    .query("chat_reads")
    .withIndex("by_user_channel", (q: any) => q.eq("user_id", userId))
    .collect();
  let readCount = 0;
  for (const read of reads) {
    if (read.team_id.toString() !== teamId.toString()) continue;
    await ctx.db.delete(read._id);
    readCount++;
  }

  // Thread follows go with the read rows and for the same reason: the Threads
  // badge counts them without re-reading their channels.
  await purgeUserTeam(ctx, userId, teamId);

  // Private rooms and DMs in this team: the member rows go too, so a former
  // teammate holds no keys. (canAccessChannel would refuse them anyway via the
  // team check — this keeps the membership table honest rather than relying on
  // the belt to cover for the suspenders.)
  const memberRows = await ctx.db
    .query("chat_channel_members")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .collect();
  for (const row of memberRows) {
    const channel = await ctx.db.get(row.channel_id);
    if (channel && channel.team_id.toString() !== teamId.toString()) continue;
    await ctx.db.delete(row._id);
  }

  const subs = await ctx.db
    .query("entity_subscriptions")
    .withIndex("by_user_entity", (q: any) =>
      q.eq("user_id", userId).eq("entity_type", "chat_channel"))
    .collect();
  let subCount = 0;
  for (const sub of subs) {
    const channelId = ctx.db.normalizeId("chat_channels", sub.entity_id);
    const channel = channelId ? await ctx.db.get(channelId) : null;
    // A subscription pointing at a channel that no longer exists is dead weight
    // too, so it goes with the rest.
    if (channel && channel.team_id.toString() !== teamId.toString()) continue;
    await ctx.db.delete(sub._id);
    subCount++;
  }

  // Does this chat notification belong to the team being left? A row whose
  // channel no longer resolves is dead weight either way and goes with the rest.
  const inThisTeam = async (notification: Doc<"notifications">) => {
    if (notification.entity_type !== "chat_channel") return false;
    const channelId = notification.entity_id
      ? ctx.db.normalizeId("chat_channels", notification.entity_id)
      : null;
    const channel = channelId ? await ctx.db.get(channelId) : null;
    return !channel || channel.team_id.toString() === teamId.toString();
  };

  // The unread bell entries first, so the outbox pass below can simply key off
  // the ids that just went away.
  const unread = await ctx.db
    .query("notifications")
    .withIndex("by_recipient_read", (q: any) =>
      q.eq("recipient_user_id", userId).eq("read", false))
    .collect();
  const dropped = new Set<string>();
  for (const notification of unread) {
    if (!(await inThisTeam(notification))) continue;
    await ctx.db.delete(notification._id);
    dropped.add(notification._id.toString());
  }

  const queued = await ctx.db
    .query("push_outbox")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .collect();
  let pushes = 0;
  for (const row of queued) {
    if (!row.notification_id) continue;
    if (!dropped.has(row.notification_id.toString())) {
      const notification = await ctx.db.get(row.notification_id);
      if (!notification || !(await inThisTeam(notification))) continue;
    }
    await ctx.db.delete(row._id);
    pushes++;
  }

  return {
    reads: readCount,
    subscriptions: subCount,
    notifications: dropped.size,
    pushes,
  };
}
