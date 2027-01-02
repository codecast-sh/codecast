// What a person sets on their machines, and asks of a cloud host.
// Pools (devices.routing_pool): who may file a machine in one, which team's
// sessions may ask for one, and keeping a placed session inside the pool it
// was sent to; the rules themselves are in shared/contracts/routingPool.
// Then a host's autoscale policy, and the wake, sleep, copy or image work
// queued on the laptop that manages it.
import type { Id } from "../_generated/dataModel";
import { isTeamMember, resolveTeamForPath, type DirectoryMapping } from "../privacy";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES, CLOUD_HOST_ACTIONS, CLOUD_HOST_MIN_MEMORY_GB, isOfferedCloudHostSize, type CloudHostAction } from "@codecast/shared/contracts";
import { newSessionRepository } from "./checkoutRepository";
import { placementScope, routableMember, samePool, type RoutingPool } from "../../../shared/contracts/routingPool";

/** Which pool a machine belongs to (devices.routing_pool). Membership routes sessions; it grants nobody access. */
export async function performSetRoutingPool(ctx: any, userId: Id<"users">, deviceId: string, pool: { team: string; name: string } | null) {
  const device = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .filter((q: any) => q.eq(q.field("device_id"), deviceId)).first();
  if (!device) throw new Error("Machine not found");
  if (!pool) return await ctx.db.patch(device._id, { routing_pool: undefined });
  const team = ctx.db.normalizeId("teams", pool.team);
  const name = pool.name.trim();
  if (!team || !await isTeamMember(ctx, userId, team) || !name || name.length > 50) throw new Error("Choose a team and a pool name");
  await ctx.db.patch(device._id, { routing_pool: { team, name } });
}

/**
 * The team a session asking for a pool belongs to, or a refusal. The composer
 * offers a pool by the project list's team, which a second clone gets from its
 * repository's rule, so a folder with no team of its own is read the same way.
 * Routing only: who reads the session is settled before this, by the folder or
 * the person's own pick.
 */
export async function poolSessionTeam(
  ctx: any,
  userId: Id<"users">,
  asked: { target_pool: RoutingPool; target_device_id?: string; cloud_device_id?: string },
  session: { runner: Id<"users">; team: Id<"teams"> | undefined; mappings: DirectoryMapping[]; folder: string | undefined },
): Promise<Id<"teams"> | undefined> {
  let team = session.team;
  if (!team) {
    const repository = await newSessionRepository(ctx, userId, session.mappings, session.folder);
    if (repository) team = resolveTeamForPath(session.mappings, session.folder, undefined, undefined, repository).teamId;
  }
  if (!asked.target_device_id || session.runner !== userId || asked.target_pool.team !== team ||
      (asked.cloud_device_id && asked.cloud_device_id !== asked.target_device_id)) throw new Error("Choose a pool for this project’s team");
  const member = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", asked.target_device_id)).first();
  if (!member?.routing_pool || !samePool(member.routing_pool, asked.target_pool) || !routableMember(member)) throw new Error("Pool membership changed. Choose the pool again.");
  return team;
}

/** A session sent to a pool stays in it, whatever roster the preparing laptop read; a machine the person named is theirs to change. */
export async function requireInPool(ctx: any, userId: Id<"users">, conv: any, deviceId: string): Promise<void> {
  if (!conv.cloud_machine_default || !conv.owner_device_id || conv.owner_device_id === deviceId || conv.cloud_placement !== "pending") return;
  const fleet = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const scope = placementScope<any>(fleet, conv.owner_device_id, conv.team_id);
  if (scope.pool && !scope.eligible.includes(deviceId)) throw new Error(`That machine is outside the session's pool (${scope.pool.name})`);
}

/** The CLI and web save the policy here. The preparing laptop applies it in cloud/hostHeadroom. */
export async function performSetCloudAutoscale(ctx: any, userId: Id<"users">, hostDeviceId: string, policy: { enabled: boolean; max_extra: number; size: string }) {
  const host = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("device_id"), hostDeviceId)).first();
  if (!host?.is_remote) throw new Error("Not a cloud host of yours");
  if (!/linux/i.test(host.platform ?? "")) throw new Error("Autoscale adds Linux hosts; a Mac needs a dedicated host first");
  if (!policy.enabled) {
    // Older clients echo the saved size. Stopping never needs a new size or cap.
    if (host.cloud_autoscale) await ctx.db.patch(host._id, { cloud_autoscale: { ...host.cloud_autoscale, enabled: false, at: Date.now() } });
    return;
  }
  if (!(CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES as readonly number[]).includes(policy.max_extra)) throw new Error(`autoscale adds 1 to ${Math.max(...CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES)} hosts`);
  if (!isOfferedCloudHostSize(policy.size)) throw new Error(`host size ${policy.size} is not offered: cloud hosts get at least ${CLOUD_HOST_MIN_MEMORY_GB} GB`);
  await ctx.db.patch(host._id, { cloud_autoscale: { enabled: policy.enabled, max_extra: policy.max_extra, size: policy.size, at: Date.now() } });
}

/**
 * The web's action on a cloud host: queued on the laptop that manages it (its
 * cloud_host report names it), else the most recently seen online laptop.
 * The host's row shows it as running at once; the laptop's next report
 * carries the outcome.
 */
export async function performCloudHostAction(ctx: any, userId: Id<"users">, hostDeviceId: string, action: CloudHostAction, arg?: string) {
  // Growing a pool is the server's own move under the cap a person set (lib/poolGrowth.ts), never a press.
  if (!CLOUD_HOST_ACTIONS.includes(action) || action === "grow") throw new Error(`unknown action ${action}`);
  // The one argument an action takes: the image to delete, or the size of the
  // new host a clone launches (CLOUD_HOST_OFFERED_SIZES, at or above the memory floor).
  if (action === "clone" && !isOfferedCloudHostSize(arg)) throw new Error(`host size ${arg} is not offered: cloud hosts get at least ${CLOUD_HOST_MIN_MEMORY_GB} GB`);
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const host = devices.find((d: any) => d.device_id === hostDeviceId);
  if (!host?.is_remote) throw new Error("Not a cloud host of yours");
  const now = Date.now();
  const online = devices.filter((d: any) => !d.is_remote && now - d.last_seen < DEVICE_ONLINE_MS).sort((a: any, b: any) => b.last_seen - a.last_seen);
  const manager = online.find((d: any) => d.device_id === host.cloud_host?.managed_by) ?? online[0];
  if (!manager) throw new Error("No laptop of yours is online to act on the host");
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "cloud_host_action" as const,
    args: JSON.stringify({ host_device_id: hostDeviceId, action, ...(action === "clone" ? { instance_type: arg } : arg ? { image_id: arg } : {}) }),
    created_at: now,
    target_device_id: manager.device_id,
  });
  if (host.cloud_host) await ctx.db.patch(host._id, { cloud_host: { ...host.cloud_host, last_action: { action, status: "running" as const, at: now } } });
  return { command_id: commandId, managed_by: manager.device_id };
}
