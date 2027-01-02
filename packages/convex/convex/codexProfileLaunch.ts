// A conversation's Codex profile: the id of a saved Codex account on its
// machine, stored on the row and read by that machine's daemon at every launch.
// The counterpart of the Claude provider profile helpers in sessionLaunch.ts,
// for the same rules: a profile is local to one machine, a start under it
// starts there or not at all, and a refusal lands before any row or process
// changes. Nothing here holds a login, a path or an endpoint.

import { v } from "convex/values";
import { fromConvexAgentType, isHostedAgentType, localAgentTypeOf } from "@codecast/shared/contracts";
import { isCodexModelId, isCodexProfileId } from "@codecast/shared/contracts/codexProfile";
import type { Doc, Id } from "./_generated/dataModel";
import { pickOwnerDevice, type RoutableDevice } from "./deviceRouting";
import { heldKeysFor } from "./lib/access";

export const CODEX_PROFILE_NOT_CODEX = "codex_profile only applies to Codex sessions";
export type CodexProfiledRow = Pick<Doc<"conversations">, "agent_type" | "codex_profile" | "codex_profile_model">;
export type CodexProfileDevice = Pick<Doc<"devices">, "codex_profiles"> | null | undefined;

const UPDATE_TO_MOVE = "Update codecast on that machine to move a session under a Codex profile";

async function deviceRow(ctx: { db: any }, userId: Id<"users">, deviceId: string | null | undefined) {
  if (!deviceId) return null;
  return await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
}

/** Why `device` can't start `agentType` under the Codex profile `profileId` (on
 *  `model`, when one is named), or null when it can. Only the ids that machine
 *  reported count, and only a value in the contract's charset is echoed back. */
export function codexProfileRefusal(device: CodexProfileDevice, agentType: string, profileId: string, model?: string | null): string | null {
  if (agentType !== "codex") return CODEX_PROFILE_NOT_CODEX;
  if (!isCodexProfileId(profileId)) return "Unknown Codex profile";
  const profile = device?.codex_profiles?.profiles.find((p) => p.id === profileId);
  if (!profile) return `This machine has no Codex profile "${profileId}"`;
  if (!device?.codex_profiles?.can_launch) return "Update codecast on this machine to start sessions under a Codex profile";
  if (model && model !== "default" && profile.models.length > 0 && !profile.models.some((m) => m.id === model)) {
    return `Codex profile "${profileId}" has no ${isCodexModelId(model) ? `model "${model}"` : "such model"}`;
  }
  return null;
}

/** dispatch.createSession's profile step, after the Claude one: `prior` is its
 *  result. A request without a Codex profile comes back as it was. One with a
 *  profile is refused before any row exists, or pinned to the machine that
 *  reported the profile, with `fields` to store beside the prior ones. */
export async function codexProfileCreate<
  O extends {
    codex_profile?: string;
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
  const profileId = opts.codex_profile;
  if (profileId === undefined) return prior;
  const devices: (Doc<"devices"> & RoutableDevice)[] = await ctx.db.query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", runnerUserId)).collect();
  const deviceId = opts.cloud_device_id ?? opts.target_device_id
    ?? pickOwnerDevice(devices, { projectPath: opts.project_path, gitRoot: opts.git_root }, Date.now()) ?? undefined;
  const refusal = codexProfileRefusal(devices.find((d) => d.device_id === deviceId), agentType, profileId, opts.model);
  if (refusal) throw new Error(refusal);
  const model = opts.model && opts.model !== "default" ? opts.model : undefined;
  return {
    // The model is the profile's own id, not a catalog key, so it leaves the
    // request; the machine is a pick, so no queue or default moves the start.
    opts: { ...opts, model: undefined, target_device_id: deviceId, target_picked: true },
    fields: { ...prior.fields, codex_profile: profileId, ...(model ? { codex_profile_model: model, model } : {}) },
  };
}

/**
 * reconfigureSession's `codex_profile`: the row fields a profile pick (or `null`,
 * back to the machine's own login) changes, and whether the call's `model` is
 * then the profile's own id rather than a catalog key. Null when the call names
 * no profile. Whether the machine has the profile and the model is checked by
 * requireClaudeProfileRestart once the row is patched, the refusal a create
 * under the profile gets (codexProfileRefusal).
 */
export function codexProfileReconfigure(
  agentType: string,
  args: { codex_profile?: string | null; model?: string },
): { patch: { codex_profile: string | undefined; codex_profile_model: string | undefined; model: string | undefined }; providerModel: boolean } | null {
  if (args.codex_profile === undefined) return null;
  if (args.codex_profile === null) return { patch: { codex_profile: undefined, codex_profile_model: undefined, model: undefined }, providerModel: false };
  if (fromConvexAgentType(agentType) !== "codex") throw new Error(CODEX_PROFILE_NOT_CODEX);
  const model = args.model && args.model !== "default" ? args.model : undefined;
  return { patch: { codex_profile: args.codex_profile, codex_profile_model: model, model }, providerModel: true };
}

/** What a fork keeps of its source's Codex profile: only the forker's own (the
 *  id names a setup on their machines), and only into a Codex fork. */
export function codexProfileCarry(source: Doc<"conversations">, forkerId: Id<"users">, forkAgentType: string | undefined) {
  return source.codex_profile && fromConvexAgentType(forkAgentType) === "codex" && source.user_id === forkerId
    ? { codex_profile: source.codex_profile, codex_profile_model: source.codex_profile_model }
    : {};
}

/** enqueueStartSession's profile step: a conversation created under a Codex
 *  profile starts under it or not at all. Null when there is no profile to
 *  apply. A refusal lands on the row as its error. */
export async function codexProfileStart(
  ctx: { db: any },
  userId: Id<"users">,
  conv: Pick<Doc<"conversations">, "_id" | "codex_profile" | "codex_profile_model"> | null | undefined,
  agentType: string,
  deviceId: string | null,
): Promise<{ refused: boolean; model: string | undefined; args: { codex_profile: string } } | null> {
  if (!conv?.codex_profile || agentType !== "codex") return null;
  const refusal = codexProfileRefusal(await deviceRow(ctx, userId, deviceId), agentType, conv.codex_profile, conv.codex_profile_model);
  if (refusal) await ctx.db.patch(conv._id, { session_error: refusal, updated_at: Date.now() });
  return { refused: refusal !== null, model: conv.codex_profile_model, args: { codex_profile: conv.codex_profile } };
}

/** A hosted conversation runs in this backend, where no profile exists. */
export function refuseHostedCodexProfile(opts: { agent_type?: string; codex_profile?: string }): void {
  if (opts.codex_profile !== undefined && isHostedAgentType(opts.agent_type)) throw new Error(CODEX_PROFILE_NOT_CODEX);
}

/** Whether this session's agent is a Codex on a profile. A fork into another
 *  agent does not carry the id and runs on that agent's own account. */
export function runsOnCodexProfile(conv: Pick<Doc<"conversations">, "agent_type" | "codex_profile">): boolean {
  return !!conv.codex_profile && fromConvexAgentType(conv.agent_type) === "codex";
}

/** Why `device` can't take over this session: it runs under a Codex profile
 *  that machine could not start, or (a move, `live`) one whose daemon predates
 *  reading a session's profile from the server. Null when it can, or has none. */
export function codexProfileMoveRefusal(conv: CodexProfiledRow, device: CodexProfileDevice, live = true): string | null {
  if (!conv.codex_profile || !runsOnCodexProfile(conv)) return null;
  const refusal = codexProfileRefusal(device, "codex", conv.codex_profile, conv.codex_profile_model);
  if (refusal) return refusal;
  return live && !device?.codex_profiles?.live_profile ? UPDATE_TO_MOVE : null;
}

/** Why a relaunch of this session on its own machine would be refused for its
 *  Codex profile, or null. For a caller that must not throw or write before it knows. */
export async function codexProfileRestartRefusal(
  ctx: { db: any },
  conv: CodexProfiledRow & Pick<Doc<"conversations">, "user_id" | "owner_device_id">,
): Promise<string | null> {
  return runsOnCodexProfile(conv) ? codexProfileMoveRefusal(conv, await deviceRow(ctx, conv.user_id, conv.owner_device_id), false) : null;
}

/** A relaunch aimed at `deviceId`, before its settings are written: the refusal
 *  for the Codex profile the row holds there, or null. */
export async function codexProfileRestartRefusalOn(
  ctx: { db: any },
  conv: CodexProfiledRow & Pick<Doc<"conversations">, "user_id" | "owner_device_id">,
  deviceId: string | null | undefined,
): Promise<string | null> {
  if (!conv.codex_profile) return null;
  const device = await deviceRow(ctx, conv.user_id, deviceId);
  // A profile kept on another machine than the one that launched the session asks that machine to launch with it: a move.
  const moving = !!conv.owner_device_id && deviceId !== conv.owner_device_id;
  return codexProfileMoveRefusal(conv, device, moving);
}

/** Where a fork that keeps its source's Codex profile runs: the source's own
 *  machine, refused before any row exists when it can't start it. Undefined for
 *  every other fork, which is routed as usual. */
export async function codexProfileForkTarget(
  ctx: { db: any },
  forkerId: Id<"users">,
  source: Doc<"conversations">,
  agentType: string,
  cloudDeviceId: string | undefined,
): Promise<string | undefined> {
  if (agentType !== "codex" || !codexProfileCarry(source, forkerId, agentType).codex_profile) return undefined;
  const deviceId = cloudDeviceId ?? source.owner_device_id;
  const refusal = codexProfileRefusal(await deviceRow(ctx, source.user_id, deviceId), "codex", source.codex_profile!, source.codex_profile_model);
  if (refusal) throw new Error(refusal);
  return deviceId;
}

/** A handoff does not carry a profile, so a Codex successor of a profile
 *  session would run on the machine's login. */
export function refuseCodexProfileHandoff(source: { codex_profile?: string } | undefined, agentType: string | undefined): void {
  if (source?.codex_profile && fromConvexAgentType(agentType) === "codex") {
    throw new Error("This session runs under a Codex profile, which a handoff can't carry yet. Start a new session under the profile.");
  }
}

/** What a resume_session carries of the conversation's Codex profile: the id,
 *  or an explicit null when it has none, with the model. A daemon records it as
 *  the server's answer, so a machine that last heard "none" cannot resume the
 *  session on the wrong login after it moved. Nothing for a non-Codex session,
 *  and only the owner's own daemon is told. */
export function codexProfileResumeArgs(conv: Doc<"conversations">, runnerId: Id<"users">): { codex_profile?: string | null; codex_profile_model?: string } {
  if (conv.user_id !== runnerId) return {};
  let agent: string | undefined;
  try {
    agent = localAgentTypeOf(conv.agent_type as any);
  } catch {
    return {};
  }
  if (agent !== "codex") return {};
  return {
    codex_profile: conv.codex_profile ?? null,
    ...(conv.codex_profile && conv.codex_profile_model ? { codex_profile_model: conv.codex_profile_model } : {}),
  };
}

/** What the daemon says of a transcript it creates for a trigger's run. */
export const runBirthArgs = {
  // The trigger this transcript is a spawned run of (the daemon's scheduler started it), so the row is born nested
  // (stampRunConversation) instead of being a loose inbox card until the run is linked.
  agent_task_id: v.optional(v.id("agent_tasks")),
  // A Codex run's profile and model as its thread started under them (bornRunProfile).
  codex_profile: v.optional(v.string()),
  codex_profile_model: v.optional(v.string()),
};

/** The profile a Codex run's conversation is born with: the one its thread started under, as the daemon names it, and
 *  never what the trigger says by now (its owner may have edited it since the claim). cc_pin_fixed is false for the
 *  reason runPinsOf gives, and its later stamp then leaves the profile alone. Nothing for any other row, and nothing unless the
 *  run's trigger is the caller's own Codex trigger (`ofCodexTrigger`, runsCodexFor): the name is the daemon's word, not a right. */
export function bornRunProfile(args: { agent_type: string; codex_profile?: string; codex_profile_model?: string }, ofCodexTrigger: boolean): Record<string, unknown> {
  if (args.agent_type !== "codex" || !ofCodexTrigger || !args.codex_profile || !isCodexProfileId(args.codex_profile)) return {};
  const model = args.codex_profile_model && isCodexModelId(args.codex_profile_model) ? args.codex_profile_model : undefined;
  return { codex_profile: args.codex_profile, cc_pin_fixed: false, ...(model ? { codex_profile_model: model, model } : {}) };
}

/** Whether `taskId` is the user's own trigger and runs Codex (its agent, or its definition's). Its profile now is not asked: its owner may
 *  have edited it since the claim, which is why the daemon names the profile its thread started under. */
export async function runsCodexFor(ctx: { db: any }, userId: Id<"users">, taskId: Id<"agent_tasks">): Promise<boolean> {
  const task = await ctx.db.get(taskId);
  if (!task || task.user_id !== userId) return false;
  let agent: string | undefined = task.agent_type ?? undefined;
  for (const key of !agent && task.agent_definition ? await heldKeysFor(ctx, userId) : []) {
    agent = (await ctx.db.query("agent_definitions").withIndex("by_workspace_name", (q: any) => q.eq("workspace", key).eq("name", task.agent_definition)).first())?.agent;
    if (agent) break;
  }
  return agent === "codex";
}
