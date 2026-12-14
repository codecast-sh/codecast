import { isClaudeProviderModelId, isClaudeProviderProfileId } from "@codecast/shared/contracts/modelOptions";
import type { Doc, Id } from "./_generated/dataModel";
import { pickOwnerDevice, type RoutableDevice } from "./deviceRouting";
import { isTeamMember } from "./privacy";
import { addSessionOwnerRow, isSessionOwner, syncPrimaryOwnerCache } from "./sessionOwners";

/**
 * The machines the viewer may start sessions on that are not their own: a
 * team agent box (a device whose daemon signs in as a bot on one of the
 * viewer's teams) and a teammate's machine they shared with one of those
 * teams (device_shares). Either way the session runs under the device's own
 * account and the creator stays an owner (retainSessionCreator).
 *
 * `canEdit` is whether the viewer may annotate the machine (its SSH host): a
 * team admin for an agent box, which has no person behind it; nobody for a
 * teammate's machine, which its owner manages on their own page.
 */
export async function listTeamMachines(ctx: { db: any }, userId: Id<"users">) {
  const memberships = await ctx.db.query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const machines: Array<{ device: any; runner: any; teamId: Id<"teams">; canEdit: boolean }> = [];
  const seen = new Set<string>();
  const add = (device: any, runner: any, teamId: Id<"teams">, canEdit: boolean) => {
    if (seen.has(device._id.toString())) return;
    seen.add(device._id.toString());
    machines.push({ device, runner, teamId, canEdit });
  };
  for (const membership of memberships) {
    const users = await ctx.db.query("users")
      .withIndex("by_team_id", (q: any) => q.eq("team_id", membership.team_id)).collect();
    for (const bot of users) {
      if (!bot.is_bot || bot._id === userId) continue;
      const devices = await ctx.db.query("devices")
        .withIndex("by_user_id", (q: any) => q.eq("user_id", bot._id)).collect();
      for (const device of devices) add(device, bot, membership.team_id, membership.role === "admin");
    }
    const shares = await ctx.db.query("device_shares")
      .withIndex("by_team", (q: any) => q.eq("team_id", membership.team_id)).collect();
    for (const share of shares) {
      if (share.user_id === userId || !(await isTeamMember(ctx, share.user_id, share.team_id))) continue;
      const device = await ctx.db.query("devices")
        .withIndex("by_user_device", (q: any) => q.eq("user_id", share.user_id).eq("device_id", share.device_id)).first();
      const owner = device && await ctx.db.get(share.user_id);
      if (owner) add(device, owner, membership.team_id, false);
    }
  }
  return machines;
}

type CloudHostReport = NonNullable<Doc<"devices">["cloud_host"]>;

/**
 * What a teammate sees of a shared cloud host's laptop report: its name
 * (deviceDisplayName reads cloud_host.name, else a teammate sees "Cloud
 * Linux"), what tells two hosts apart on a machine chip, and what the
 * asleep/gone checks compare. The owner's costs, images, held logins and wake
 * output stay on the owner's own roster.
 */
export function teammateCloudHost(r: CloudHostReport | undefined) {
  if (!r) return undefined;
  const { name, managed_by, state, at, instance_id, instance_type, region } = r;
  return { name, managed_by, state, at, instance_id, instance_type, region };
}

/**
 * Is this device (not the viewer's own) one of their team machines? The same
 * rule as listTeamMachines, answered for one row without walking the roster,
 * so a subscribed query reads one device's facts and nothing else.
 */
export async function isTeamMachineFor(ctx: { db: any }, userId: Id<"users">, device: any): Promise<boolean> {
  const runner = await ctx.db.get(device.user_id);
  if (!runner) return false;
  if (runner.is_bot) return !!runner.team_id && await isTeamMember(ctx, userId, runner.team_id);
  const shares = await ctx.db.query("device_shares")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", device.user_id).eq("device_id", device.device_id)).collect();
  for (const share of shares) {
    if (await isTeamMember(ctx, userId, share.team_id) && await isTeamMember(ctx, device.user_id, share.team_id)) return true;
  }
  return false;
}

export async function resolveSessionLaunchDevice(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId: string,
) {
  const own = await ctx.db.query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
  if (own) return own;
  const matches = (await listTeamMachines(ctx, userId)).filter(({ device }) => device.device_id === deviceId);
  if (matches.length > 1) throw new Error("Ambiguous team machine");
  return matches[0]?.device ?? null;
}

export async function sessionLaunchRunner(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId?: string | null,
): Promise<Id<"users">> {
  if (!deviceId) return userId;
  const device = await resolveSessionLaunchDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device: choose one of your machines or one your team shares");
  return device.user_id;
}

export async function retainSessionCreator(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  creatorUserId: Id<"users">,
  runnerUserId: Id<"users">,
) {
  if (creatorUserId === runnerUserId) return;
  await addSessionOwnerRow(ctx, conversationId, creatorUserId, creatorUserId);
  await syncPrimaryOwnerCache(ctx, conversationId);
}

export async function findAgentBoxSessionCreatedBy(
  ctx: { db: any },
  sessionId: string,
  creatorUserId: Id<"users">,
) {
  const rows = await ctx.db.query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId)).collect();
  for (const row of rows) {
    if (row.author_user_id === creatorUserId && await isSessionOwner(ctx, row._id, creatorUserId)) return row;
  }
  return null;
}

/**
 * Why `device` can't start `agentType` under the Claude provider profile
 * `profileId` (on `model`, when one is named), or null when it can. A profile
 * is local to a machine: only the ids that machine reported count, and only a
 * value in the contract's charset is echoed back.
 */
export function claudeProfileRefusal(
  device: Pick<Doc<"devices">, "claude_profiles"> | null | undefined,
  agentType: string,
  profileId: string,
  model?: string | null,
): string | null {
  if (agentType !== "claude") return "A Claude provider profile only applies to Claude Code sessions";
  if (!isClaudeProviderProfileId(profileId)) return "Unknown Claude provider profile";
  const profile = device?.claude_profiles?.profiles.find((p) => p.id === profileId);
  if (!profile) return `This machine has no Claude provider profile "${profileId}"`;
  if (!device?.claude_profiles?.can_launch) return "Update codecast on this machine to start sessions under a Claude provider profile";
  if (model && model !== "default" && !profile.models.some((m) => m.id === model)) {
    return `Claude provider profile "${profileId}" has no ${isClaudeProviderModelId(model) ? `model "${model}"` : "such model"}`;
  }
  return null;
}

/**
 * dispatch.createSession's profile step. A request without a profile comes back
 * untouched. One with a profile is refused before any row exists, or pinned to
 * the machine that reported the profile, with `fields` to store on the row.
 */
export async function claudeProfileCreate<
  O extends {
    claude_profile?: string;
    model?: string;
    target_device_id?: string;
    target_picked?: boolean;
    cloud_device_id?: string;
    project_path?: string;
    git_root?: string;
  },
>(ctx: { db: any }, runnerUserId: Id<"users">, agentType: string, opts: O) {
  const profileId = opts.claude_profile;
  if (profileId === undefined) return { opts, fields: {} };
  const devices: (Doc<"devices"> & RoutableDevice)[] = await ctx.db.query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", runnerUserId)).collect();
  const deviceId = opts.cloud_device_id ?? opts.target_device_id
    ?? pickOwnerDevice(devices, { projectPath: opts.project_path, gitRoot: opts.git_root }, Date.now()) ?? undefined;
  const refusal = claudeProfileRefusal(devices.find((d) => d.device_id === deviceId), agentType, profileId, opts.model);
  if (refusal) throw new Error(refusal);
  const model = opts.model && opts.model !== "default" ? opts.model : undefined;
  return {
    // The model is the profile's own id, not a catalog key, so it leaves the
    // request; the machine is a pick, so no queue or default moves the start.
    opts: { ...opts, model: undefined, target_device_id: deviceId, target_picked: true },
    fields: { claude_profile: profileId, ...(model ? { claude_profile_model: model, model } : {}) },
  };
}

/** What a fork keeps of its source's profile: only the forker's own, since the
 *  id names a setup on their machines. */
export function claudeProfileCarry(source: Doc<"conversations">, forkerId: Id<"users">) {
  return source.claude_profile && source.user_id === forkerId
    ? { claude_profile: source.claude_profile, claude_profile_model: source.claude_profile_model }
    : {};
}

/**
 * enqueueStartSession's profile step: a conversation created under a profile
 * starts under it or not at all. Null when there is no profile to apply. A
 * refusal lands on the row as its error.
 */
export async function claudeProfileStart(
  ctx: { db: any },
  userId: Id<"users">,
  conv: Pick<Doc<"conversations">, "_id" | "claude_profile" | "claude_profile_model"> | null | undefined,
  agentType: string,
  deviceId: string | null,
): Promise<{ refused: boolean; model: string | undefined; args: { claude_profile: string } } | null> {
  if (!conv?.claude_profile || agentType !== "claude") return null;
  const device = deviceId
    ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first()
    : null;
  const refusal = claudeProfileRefusal(device, agentType, conv.claude_profile, conv.claude_profile_model);
  if (refusal) await ctx.db.patch(conv._id, { session_error: refusal, updated_at: Date.now() });
  return { refused: refusal !== null, model: conv.claude_profile_model, args: { claude_profile: conv.claude_profile } };
}
