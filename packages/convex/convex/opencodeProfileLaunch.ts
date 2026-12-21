// A conversation's OpenCode profile: the id of an isolated OpenCode setup on its
// machine, stored on the row and read by that machine's daemon at every launch.
// The counterpart of codexProfileLaunch.ts, for the same rules: a profile is
// local to one machine, a start under it starts there or not at all, and a
// refusal lands before any row or process changes. Nothing here holds a key, a
// path or an endpoint. Plain helpers only, no Convex registrations.

import { fromConvexAgentType, isHostedAgentType, localAgentTypeOf } from "@codecast/shared/contracts";
import { isOpencodeModelId, isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import type { Doc, Id } from "./_generated/dataModel";
import { pickOwnerDevice, type RoutableDevice } from "./deviceRouting";

export const OPENCODE_PROFILE_NOT_OPENCODE = "opencode_profile only applies to OpenCode sessions";
export type OpencodeProfiledRow = Pick<Doc<"conversations">, "agent_type" | "opencode_profile" | "opencode_profile_model">;
export type OpencodeProfileDevice = Pick<Doc<"devices">, "opencode_profiles"> | null | undefined;

const UPDATE_TO_MOVE = "Update codecast on that machine to move a session under an OpenCode profile";

async function deviceRow(ctx: { db: any }, userId: Id<"users">, deviceId: string | null | undefined) {
  if (!deviceId) return null;
  return await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
}

/** Why `device` can't start `agentType` under the OpenCode profile `profileId` (on
 *  `model`, when one is named), or null when it can. Only the ids that machine
 *  reported count, and only a value in the contract's charset is echoed back. */
export function opencodeProfileRefusal(device: OpencodeProfileDevice, agentType: string, profileId: string, model?: string | null): string | null {
  if (agentType !== "opencode") return OPENCODE_PROFILE_NOT_OPENCODE;
  if (!isOpencodeProfileId(profileId)) return "Unknown OpenCode profile";
  const profile = device?.opencode_profiles?.profiles.find((p) => p.id === profileId);
  if (!profile) return `This machine has no OpenCode profile "${profileId}"`;
  if (!device?.opencode_profiles?.can_launch) return "Update codecast on this machine to start sessions under an OpenCode profile";
  if (model && model !== "default" && profile.models.length > 0 && !profile.models.some((m) => m.id === model)) {
    return `OpenCode profile "${profileId}" has no ${isOpencodeModelId(model) ? `model "${model}"` : "such model"}`;
  }
  return null;
}

/** dispatch.createSession's profile step, after the Claude and Codex ones: `prior`
 *  is their result. A request without an OpenCode profile comes back as it was,
 *  with no read. One with a profile is refused before any row exists, or pinned
 *  to the machine that reported the profile, with `fields` to store beside the
 *  prior ones. */
export async function opencodeProfileCreate<
  O extends {
    opencode_profile?: string;
    model?: string;
    target_device_id?: string;
    target_picked?: boolean;
    cloud_device_id?: string;
    project_path?: string;
    git_root?: string;
  },
  F extends object,
>(ctx: { db: any }, runnerUserId: Id<"users">, agentType: string, prior: { opts: O; fields: F }) {
  const opts = prior.opts;
  const profileId = opts.opencode_profile;
  if (profileId === undefined) return prior;
  const devices: (Doc<"devices"> & RoutableDevice)[] = await ctx.db.query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", runnerUserId)).collect();
  const deviceId = opts.cloud_device_id ?? opts.target_device_id
    ?? pickOwnerDevice(devices, { projectPath: opts.project_path, gitRoot: opts.git_root }, Date.now()) ?? undefined;
  const refusal = opencodeProfileRefusal(devices.find((d) => d.device_id === deviceId), agentType, profileId, opts.model);
  if (refusal) throw new Error(refusal);
  const model = opts.model && opts.model !== "default" ? opts.model : undefined;
  return {
    // The model is the profile's own id, not a catalog key, so it leaves the
    // request; the machine is a pick, so no queue or default moves the start.
    opts: { ...opts, model: undefined, target_device_id: deviceId, target_picked: true },
    fields: { ...prior.fields, opencode_profile: profileId, ...(model ? { opencode_profile_model: model, model } : {}) },
  };
}

/**
 * reconfigureSession's `opencode_profile`: the row fields a profile pick (or
 * `null`, back to the machine's own setup) changes, and whether the call's
 * `model` is then the profile's own id rather than a catalog key. Null when the
 * call names no profile. Whether the machine has the profile and the model is
 * checked by requireClaudeProfileRestart once the row is patched, the refusal a
 * create under the profile gets (opencodeProfileRefusal).
 */
export function opencodeProfileReconfigure(
  agentType: string,
  args: { opencode_profile?: string | null; model?: string },
): { patch: { opencode_profile: string | undefined; opencode_profile_model: string | undefined; model: string | undefined }; providerModel: boolean } | null {
  if (args.opencode_profile === undefined) return null;
  if (args.opencode_profile === null) return { patch: { opencode_profile: undefined, opencode_profile_model: undefined, model: undefined }, providerModel: false };
  if (fromConvexAgentType(agentType) !== "opencode") throw new Error(OPENCODE_PROFILE_NOT_OPENCODE);
  const model = args.model && args.model !== "default" ? args.model : undefined;
  return { patch: { opencode_profile: args.opencode_profile, opencode_profile_model: model, model }, providerModel: true };
}

/** A fork of a session under an OpenCode profile is refused in this release. An
 *  OpenCode fork is made by the machine's own OpenCode server, which would copy
 *  the session out of the machine's database and run it on the machine's login.
 *  Refused only where the fork would have kept the profile (the forker's own
 *  session, into an OpenCode fork): another user's fork never carries the id, and
 *  a switch to another agent runs on that agent's own account. */
export function refuseOpencodeProfileFork(source: Pick<Doc<"conversations">, "user_id" | "opencode_profile">, forkerId: Id<"users">, forkAgentType: string | undefined): void {
  if (source.opencode_profile && source.user_id === forkerId && fromConvexAgentType(forkAgentType) === "opencode") {
    throw new Error("This session runs under an OpenCode profile, which a fork can't carry yet. Start a new session under the profile.");
  }
}

/** enqueueStartSession's profile step: a conversation created under an OpenCode
 *  profile starts under it or not at all. Null, with no read, when there is no
 *  profile to apply. A refusal lands on the row as its error. */
export async function opencodeProfileStart(
  ctx: { db: any },
  userId: Id<"users">,
  conv: Pick<Doc<"conversations">, "_id" | "opencode_profile" | "opencode_profile_model"> | null | undefined,
  agentType: string,
  deviceId: string | null,
): Promise<{ refused: boolean; model: string | undefined; args: { opencode_profile: string } } | null> {
  if (!conv?.opencode_profile || agentType !== "opencode") return null;
  const refusal = opencodeProfileRefusal(await deviceRow(ctx, userId, deviceId), agentType, conv.opencode_profile, conv.opencode_profile_model);
  if (refusal) await ctx.db.patch(conv._id, { session_error: refusal, updated_at: Date.now() });
  return { refused: refusal !== null, model: conv.opencode_profile_model, args: { opencode_profile: conv.opencode_profile } };
}

/** A hosted conversation runs in this backend, where no profile exists. */
export function refuseHostedOpencodeProfile(opts: { agent_type?: string; opencode_profile?: string }): void {
  if (opts.opencode_profile !== undefined && isHostedAgentType(opts.agent_type)) throw new Error(OPENCODE_PROFILE_NOT_OPENCODE);
}

/** Whether this session's agent is an OpenCode on a profile. A fork into another
 *  agent does not carry the id and runs on that agent's own account. */
export function runsOnOpencodeProfile(conv: Pick<Doc<"conversations">, "agent_type" | "opencode_profile">): boolean {
  return !!conv.opencode_profile && fromConvexAgentType(conv.agent_type) === "opencode";
}

/** Why `device` can't take over this session: it runs under an OpenCode profile
 *  that machine could not start, or (a move, `live`) one whose daemon predates
 *  reading a session's profile from the server. Null when it can, or has none. */
export function opencodeProfileMoveRefusal(conv: OpencodeProfiledRow, device: OpencodeProfileDevice, live = true): string | null {
  if (!conv.opencode_profile || !runsOnOpencodeProfile(conv)) return null;
  const refusal = opencodeProfileRefusal(device, "opencode", conv.opencode_profile, conv.opencode_profile_model);
  if (refusal) return refusal;
  return live && !device?.opencode_profiles?.live_profile ? UPDATE_TO_MOVE : null;
}

/** Why a relaunch of this session on its own machine would be refused for its
 *  OpenCode profile, or null. For a caller that must not throw or write before it knows. */
export async function opencodeProfileRestartRefusal(
  ctx: { db: any },
  conv: OpencodeProfiledRow & Pick<Doc<"conversations">, "user_id" | "owner_device_id">,
): Promise<string | null> {
  return runsOnOpencodeProfile(conv) ? opencodeProfileMoveRefusal(conv, await deviceRow(ctx, conv.user_id, conv.owner_device_id), false) : null;
}

/** A relaunch aimed at `deviceId`, before its settings are written: the refusal
 *  for the OpenCode profile the row holds there, or null. */
export async function opencodeProfileRestartRefusalOn(
  ctx: { db: any },
  conv: OpencodeProfiledRow & Pick<Doc<"conversations">, "user_id" | "owner_device_id">,
  deviceId: string | null | undefined,
): Promise<string | null> {
  if (!conv.opencode_profile) return null;
  const device = await deviceRow(ctx, conv.user_id, deviceId);
  // A profile kept on another machine than the one that launched the session asks that machine to launch with it: a move.
  const moving = !!conv.owner_device_id && deviceId !== conv.owner_device_id;
  return opencodeProfileMoveRefusal(conv, device, moving);
}

/** A handoff does not carry a profile, so an OpenCode successor of a profile
 *  session would run on the machine's login. */
export function refuseOpencodeProfileHandoff(source: { opencode_profile?: string } | undefined, agentType: string | undefined): void {
  if (source?.opencode_profile && fromConvexAgentType(agentType) === "opencode") {
    throw new Error("This session runs under an OpenCode profile, which a handoff can't carry yet. Start a new session under the profile.");
  }
}

/** What a resume_session carries of the conversation's OpenCode profile: the id,
 *  or an explicit null when it has none, with the model. A daemon records it as
 *  the server's answer, so a machine that last heard "none" cannot resume the
 *  session on the wrong login after it moved. Nothing for a non-OpenCode session,
 *  and only the owner's own daemon is told. Reads nothing. */
export function opencodeProfileResumeArgs(conv: Doc<"conversations">, runnerId: Id<"users">): { opencode_profile?: string | null; opencode_profile_model?: string } {
  if (conv.user_id !== runnerId) return {};
  let agent: string | undefined;
  try {
    agent = localAgentTypeOf(conv.agent_type as any);
  } catch {
    return {};
  }
  if (agent !== "opencode") return {};
  return {
    opencode_profile: conv.opencode_profile ?? null,
    ...(conv.opencode_profile && conv.opencode_profile_model ? { opencode_profile_model: conv.opencode_profile_model } : {}),
  };
}

/** What a daemon that found a session in an OpenCode profile's own store may write onto the row: the profile, and the
 *  model when it knows one. The row's owner is checked by the caller. Never a different profile than the row has (a
 *  launch or a person set that one) and never a clear, so a repeat is a no-op; the model is filled only when the row
 *  has none. A stamp is never undone: even if the machine's own store later gets a copy of the session, the row keeps
 *  the profile. Returns what the row holds afterwards. */
export async function stampOpencodeStoreProfile(
  ctx: { db: any },
  conv: Pick<Doc<"conversations">, "_id" | "agent_type" | "opencode_profile" | "opencode_profile_model">,
  profileId: string,
  model?: string,
): Promise<{ recorded: boolean; opencode_profile: string }> {
  if (!isOpencodeProfileId(profileId)) throw new Error("Unknown OpenCode profile");
  if (model !== undefined && !isOpencodeModelId(model)) throw new Error("Unknown OpenCode model");
  if (fromConvexAgentType(conv.agent_type) !== "opencode") throw new Error(OPENCODE_PROFILE_NOT_OPENCODE);
  if (conv.opencode_profile && conv.opencode_profile !== profileId) return { recorded: false, opencode_profile: conv.opencode_profile };
  const patch = {
    ...(conv.opencode_profile ? {} : { opencode_profile: profileId }),
    ...(model && !conv.opencode_profile_model ? { opencode_profile_model: model } : {}),
  };
  if (Object.keys(patch).length === 0) return { recorded: false, opencode_profile: profileId };
  await ctx.db.patch(conv._id, patch);
  return { recorded: true, opencode_profile: profileId };
}
