// A team host's heartbeat linking it to the team's members. A leaf, so
// users.ts (every heartbeat) does not load teamHosts.ts.
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { isLinuxUserName } from "@codecast/shared/contracts/teamHosts";
import { isTeamMember } from "../privacy";

type Ctx = { db: any };

/** A host key is the box's own random id: hex, long enough to be unguessable. */
export function isHostKey(key: string): boolean {
  return /^[a-f0-9]{32,64}$/.test(key);
}

export async function membersOf(ctx: Ctx, hostId: Id<"team_hosts">): Promise<Doc<"team_host_members">[]> {
  return ctx.db.query("team_host_members").withIndex("by_host", (q: any) => q.eq("host_id", hostId)).collect();
}

// ---------------------------------------------------------------------------
// Every daemon on the box: the heartbeat link
// ---------------------------------------------------------------------------

/**
 * A daemon beat from a team machine (its marker's key, the Linux user it runs
 * as). The one way a member becomes ready: a joined member's new daemon and a
 * hand-made one on an older box converge on the same row. Returns the
 * machine's name, which the device takes as its label, or null when the key
 * names no machine or the person is not on its team. Writes only on change.
 */
export async function linkTeamHostBeat(
  ctx: MutationCtx,
  userId: Id<"users">,
  deviceId: string,
  beat: { key: string; linux_user: string },
): Promise<{ name: string } | null> {
  if (!isHostKey(beat.key) || !isLinuxUserName(beat.linux_user)) return null;
  const host = await ctx.db.query("team_hosts").withIndex("by_host_key", (q: any) => q.eq("host_key", beat.key)).first();
  if (!host || !(await isTeamMember(ctx, userId, host.team_id))) return null;
  const now = Date.now();
  if (host.admin_user_id === userId && host.admin_linux_user === beat.linux_user && host.admin_device_id !== deviceId) {
    await ctx.db.patch(host._id, { admin_device_id: deviceId });
  }
  const members = await membersOf(ctx, host._id);
  const mine = members.find((m) => m.user_id === userId);
  if (!mine) {
    if (members.some((m) => m.linux_user === beat.linux_user)) return null;
    await ctx.db.insert("team_host_members", {
      host_id: host._id, user_id: userId, linux_user: beat.linux_user, device_id: deviceId,
      status: "ready", requested_at: now, ready_at: now,
    });
  } else if (mine.status !== "removing" && (mine.status !== "ready" || mine.device_id !== deviceId || mine.linux_user !== beat.linux_user)) {
    await ctx.db.patch(mine._id, {
      status: "ready", device_id: deviceId, linux_user: beat.linux_user,
      step: undefined, error: undefined, voucher: undefined, ready_at: mine.ready_at ?? now,
    });
  }
  return { name: host.name };
}
