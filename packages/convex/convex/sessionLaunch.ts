import { AGENT_MODEL_CONFIG, findModelOption, fromConvexAgentType, isHostedAgentType, localAgentTypeOf, modelAgentKey, type ConvexAgentType } from "@codecast/shared/contracts";
import { claudeProfileResumeArgs } from "./lib/claudeProfileArgs";
import { opencodeProfileMoveRefusal, opencodeProfileReconfigure, opencodeProfileResumeArgs, opencodeProfileRestartRefusal, opencodeProfileRestartRefusalOn, refuseOpencodeProfileHandoff, refuseHostedOpencodeProfile, type OpencodeProfileDevice, type OpencodeProfiledRow } from "./opencodeProfileLaunch";
import { codexProfileMoveRefusal, codexProfileReconfigure, codexProfileResumeArgs, codexProfileRestartRefusal, codexProfileRestartRefusalOn, refuseCodexProfileHandoff, refuseHostedCodexProfile, type CodexProfileDevice, type CodexProfiledRow } from "./codexProfileLaunch";
import { isClaudeProviderModelId, isClaudeProviderProfileId } from "@codecast/shared/contracts/modelOptions";
import { noMemoryRefusalText } from "@codecast/shared/contracts/noMemoryLaunch";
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
  const machines: Array<{ device: any; runner: any; teamId: Id<"teams">; teams: Id<"teams">[]; canEdit: boolean }> = [];
  const seen = new Map<string, Id<"teams">[]>();
  const add = (device: any, runner: any, teamId: Id<"teams">, canEdit: boolean) => {
    const key = device._id.toString();
    const teams = seen.get(key);
    if (teams) {
      if (!teams.includes(teamId)) teams.push(teamId);
      return;
    }
    const shared = [teamId];
    seen.set(key, shared);
    machines.push({ device, runner, teamId, teams: shared, canEdit });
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

const CLAUDE_PROFILE_NOT_CLAUDE = "claude_profile only applies to Claude Code sessions";
type ProfiledRow = Pick<Doc<"conversations">, "agent_type" | "claude_profile" | "claude_profile_model"> & Partial<Pick<Doc<"conversations">, "cc_pin_fixed">> & { no_memory?: boolean } & Partial<CodexProfiledRow> & Partial<OpencodeProfiledRow>;
type ProfileDevice = (Pick<Doc<"devices">, "claude_profiles"> & Partial<Pick<Doc<"devices">, "run_pins">> & Partial<Exclude<CodexProfileDevice, null | undefined>> & Partial<Exclude<OpencodeProfileDevice, null | undefined>>) | null | undefined;

async function deviceRow(ctx: { db: any }, userId: Id<"users">, deviceId: string | null | undefined) {
  if (!deviceId) return null;
  return await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
}

/**
 * Why a session without memory cannot go to this machine, or null when it can (or the session has memory, or no machine
 * is named). The machine says what it can do: its daemon reports `no_memory_launch` in its heartbeat settings, and a
 * machine that says nothing cannot: an older Codecast has no code that reads the flag, and would start the session with
 * memory and answer with a plain success. A machine that has this server as an extra server says nothing in any version
 * (cli servers/shareOut.ts sends no such field), and the row does not tell the two apart, so the refusal names both.
 */
export function noMemoryRefusal(device: { device_id?: string; label?: string; display_name?: string; settings?: { no_memory_launch?: boolean } } | null | undefined, noMemory: unknown, deviceId?: string | null): string | null {
  if (noMemory !== true || (!device && !deviceId)) return null;
  if (device?.settings?.no_memory_launch === true) return null;
  // The sentence and the phrase the phone looks for come from one place; a machine with no row is "That machine", never its raw id.
  return noMemoryRefusalText(device?.display_name || device?.label);
}

/** noMemoryRefusal for a machine named by its id (the user's own device row is read only for a session without memory). */
export async function noMemoryDeviceProblem(ctx: { db: any }, userId: Id<"users">, deviceId: string | null | undefined, noMemory: unknown): Promise<string | null> {
  if (noMemory !== true || !deviceId) return null;
  return noMemoryRefusal(await deviceRow(ctx, userId, deviceId), noMemory, deviceId);
}

/** `deviceId` as it came, or a throw with the refusal when a session without memory is sent to a machine that cannot start one. */
export async function noMemoryTarget<T extends string | null | undefined>(ctx: { db: any }, userId: Id<"users">, deviceId: T, noMemory: unknown): Promise<T> {
  const problem = await noMemoryDeviceProblem(ctx, userId, deviceId, noMemory);
  if (problem) throw new Error(problem);
  return deviceId;
}

/**
 * Why `device` can't start `agentType` under the Claude provider profile
 * `profileId` (on `model`, when one is named), or null when it can. A profile
 * is local to a machine: only the ids that machine reported count, and only a
 * value in the contract's charset is echoed back.
 */
export function claudeProfileRefusal(
  device: ProfileDevice,
  agentType: string,
  profileId: string,
  model?: string | null,
): string | null {
  if (agentType !== "claude") return CLAUDE_PROFILE_NOT_CLAUDE;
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
 *  id names a setup on their machines, and only into a Claude fork, so a fork
 *  into another agent never holds an id a later switch back to Claude would
 *  launch under unasked. */
export function claudeProfileCarry(source: Doc<"conversations">, forkerId: Id<"users">, forkAgentType: string | undefined) {
  return source.claude_profile && fromConvexAgentType(forkAgentType) === "claude" && source.user_id === forkerId
    ? { claude_profile: source.claude_profile, claude_profile_model: source.claude_profile_model }
    : {};
}

/** What a session says of a refused profile: a trigger's pin (cc_pin_fixed) is its owner's, so whoever opens the session
 *  reads no profile id (the caller keeps the full reason). */
export const shownProfileRefusal = (conv: { cc_pin_fixed?: boolean }, refusal: string): string =>
  conv.cc_pin_fixed === true ? "The profile this trigger is pinned to is not available on this machine" : refusal;

/**
 * What a fork keeps of its source's pinned Claude account. An account is a
 * name on one machine, so the pin travels only when the same person forks on
 * the machine that runs the source: the fork row holds it, and the daemon's
 * resume reads it as it reads any pin. Elsewhere the fork opens on that
 * machine's own account, and for a pin a person chose the command says so
 * (`fork_account`, never the account's name: the fork's row holds the command,
 * and the row's readers do not read the owner's accounts) so the daemon can say
 * on the session what it knows once it runs. A teammate's fork gets neither the
 * pin nor the notice: the account is the owner's. A provider-profile session
 * has its own credentials, so no account applies to it. A fork of a trigger's
 * run is a person's session, not held to the pin, but the account it names is
 * still kept from everyone else (pinKeptFrom): `cc_pin_fixed: false` says both.
 */
export function claudeAccountFork(
  source: Doc<"conversations">,
  forkerId: Id<"users">,
  forkAgentType: string | undefined,
  targetDeviceId: string | undefined,
): { fields: { cc_account?: string; cc_account_auto?: boolean; cc_pin_fixed?: false }; command: { fork_account?: "kept" | "elsewhere" } } {
  const none = { fields: {}, command: {} };
  if (!source.cc_account || source.claude_profile || fromConvexAgentType(forkAgentType) !== "claude" || source.user_id !== forkerId) return none;
  const person = source.cc_account_auto !== true;
  if (!targetDeviceId || targetDeviceId !== source.owner_device_id) return person ? { fields: {}, command: { fork_account: "elsewhere" } } : none;
  return {
    fields: { cc_account: source.cc_account, ...(source.cc_account_auto ? { cc_account_auto: true } : {}), ...(typeof source.cc_pin_fixed === "boolean" ? { cc_pin_fixed: false as const } : {}) },
    command: person ? { fork_account: "kept" } : {},
  };
}

/**
 * enqueueStartSession's profile step: a conversation created under a profile
 * starts under it or not at all. Null when there is no profile to apply. A
 * refusal lands on the row as its error.
 */
export async function claudeProfileStart(
  ctx: { db: any },
  userId: Id<"users">,
  conv: Pick<Doc<"conversations">, "_id" | "claude_profile" | "claude_profile_model" | "cc_pin_fixed"> | null | undefined,
  agentType: string,
  deviceId: string | null,
): Promise<{ refused: boolean; model: string | undefined; args: { claude_profile: string } } | null> {
  if (!conv?.claude_profile || agentType !== "claude") return null;
  const device = await deviceRow(ctx, userId, deviceId);
  const refusal = claudeProfileRefusal(device, agentType, conv.claude_profile, conv.claude_profile_model);
  if (refusal) await ctx.db.patch(conv._id, { session_error: shownProfileRefusal(conv, refusal), updated_at: Date.now() });
  return { refused: refusal !== null, model: conv.claude_profile_model, args: { claude_profile: conv.claude_profile } };
}

const CLAUDE_PROFILE_UPDATE_TO_CHANGE = "Update codecast on this machine to change a session's Claude provider profile";
const CLAUDE_PROFILE_UPDATE_TO_MOVE = "Update codecast on that machine to move a session under a Claude provider profile";

/** Names in a sentence: "A", "A or B", "A, B or C". */
export function orList(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** A hosted conversation runs in this backend, where no profile exists. */
export function refuseHostedClaudeProfile(opts: { agent_type?: string; claude_profile?: string; codex_profile?: string; opencode_profile?: string }): void {
  refuseHostedCodexProfile(opts);
  refuseHostedOpencodeProfile(opts);
  if (opts.claude_profile !== undefined && isHostedAgentType(opts.agent_type)) throw new Error(CLAUDE_PROFILE_NOT_CLAUDE);
}

/** Whether this session's agent is a Claude Code on a provider profile. A fork
 *  into another agent does not carry the id (claudeProfileCarry) and runs on
 *  that agent's own account. */
export function runsOnClaudeProfile(conv: Pick<Doc<"conversations">, "agent_type" | "claude_profile">): boolean {
  return !!conv.claude_profile && fromConvexAgentType(conv.agent_type) === "claude";
}

/** What a run held to its trigger's pin (cc_pin_fixed) says of a machine whose daemon does not keep such pins: it would run
 *  a pooled one on the account its store is on. It names no account, since whoever may open the session reads it. */
export const PIN_NEEDS_NEWER_DAEMON = "The codecast on that machine is too old to keep the account or profile this run's trigger is pinned to. Update codecast there and try again";

/** Why `device` can't take over this session: it is a trigger's run and that
 *  machine would not keep its pin (a move, `live`: a restart is refused by
 *  enqueueStartSession), it runs under a Claude provider
 *  profile that machine could not start, or (a move, `live`) one whose daemon
 *  predates reading a session's profile from the server and would resume it on
 *  the default account. Null when it can, or has no profile. */
export function claudeProfileMoveRefusal(conv: ProfiledRow, device: ProfileDevice, live = true): string | null {
  // A session without memory goes only to a machine that says it can start one (noMemoryRefusal above), the same kind of
  // ability as a daemon that reads a session's profile, so every move and every relaunch on another machine asks here.
  const noMemory = noMemoryRefusal(device as any, conv.no_memory);
  if (noMemory) return noMemory;
  if (live && conv.cc_pin_fixed === true && !device?.run_pins) return PIN_NEEDS_NEWER_DAEMON;
  // A Codex profile is held to the same rule (codexProfileLaunch.ts).
  const codexRefusal = codexProfileMoveRefusal(conv as CodexProfiledRow, device as CodexProfileDevice, live);
  if (codexRefusal) return codexRefusal;
  // So is an OpenCode profile (opencodeProfileLaunch.ts).
  const opencodeRefusal = opencodeProfileMoveRefusal(conv as OpencodeProfiledRow, device as OpencodeProfileDevice, live);
  if (opencodeRefusal) return opencodeRefusal;
  if (!conv.claude_profile || !runsOnClaudeProfile(conv)) return null;
  const refusal = claudeProfileRefusal(device, "claude", conv.claude_profile, conv.claude_profile_model);
  if (refusal) return refusal;
  return live && !device?.claude_profiles?.live_profile ? CLAUDE_PROFILE_UPDATE_TO_MOVE : null;
}

/** Throws that refusal. Called before a move writes or releases anything, or the
 *  session would be left on a machine that will not run it. */
export function requireClaudeProfileOn(conv: ProfiledRow, device: ProfileDevice, live = true): void {
  const refusal = claudeProfileMoveRefusal(conv, device, live);
  if (refusal) throw new Error(refusal);
}

/** requireClaudeProfileOn for a relaunch aimed at `deviceId`, before its settings are written. */
export async function requireClaudeProfileRestart(
  ctx: { db: any },
  conv: ProfiledRow & Pick<Doc<"conversations">, "user_id" | "owner_device_id">,
  deviceId: string | null | undefined,
  /** This relaunch picks, changes or clears the session's profile. */
  changesProfile = false,
): Promise<void> {
  const noMemory = await noMemoryDeviceProblem(ctx, conv.user_id, deviceId, conv.no_memory);
  if (noMemory) throw new Error(noMemory);
  const codexRefusal = conv.codex_profile ? await codexProfileRestartRefusalOn(ctx, conv as any, deviceId) : null;
  if (codexRefusal) throw new Error(codexRefusal);
  const opencodeRefusal = conv.opencode_profile ? await opencodeProfileRestartRefusalOn(ctx, conv as any, deviceId) : null;
  if (opencodeRefusal) throw new Error(opencodeRefusal);
  const device = conv.claude_profile || changesProfile ? await deviceRow(ctx, conv.user_id, deviceId) : null;
  // A profile kept on another machine than the one that launched the session asks that machine to launch with it: a move.
  // A row no machine owns (never launched) moves from nowhere, and its first start carries the profile anyway.
  // The reconfigure caller passes the owner the row had before its patch, which an unpark clears, so an unparked row still counts as owned.
  const moving = !!conv.owner_device_id && deviceId !== conv.owner_device_id;
  if (conv.claude_profile) requireClaudeProfileOn(conv, device, false);
  // An older daemon keeps what it heard at its first launch, so it cannot take a profile change to a session that already ran.
  // That holds for a profile being set, and for a change on the machine that launched the session. Leaving the profile for
  // another machine (a machine switch) is not held up: that machine never launched the session and has no answer to keep.
  const staleAnswer = !!conv.claude_profile || (!!conv.owner_device_id && !moving);
  if (changesProfile && staleAnswer && device && !device.claude_profiles?.live_profile) throw new Error(CLAUDE_PROFILE_UPDATE_TO_CHANGE);
  if (conv.claude_profile && moving) requireClaudeProfileOn(conv, device, true);
}

/** Why a relaunch of this session on its own machine would be refused for its
 *  profile, or null. For a caller that must not throw or write before it knows
 *  (context recovery queues a prompt first). */
export async function claudeProfileRestartRefusal(
  ctx: { db: any },
  conv: ProfiledRow & Pick<Doc<"conversations">, "user_id" | "owner_device_id">,
): Promise<string | null> {
  // Every applicable check runs, and the first refusal wins, so a profile that passes does not skip the others.
  return (await noMemoryDeviceProblem(ctx, conv.user_id, conv.owner_device_id, conv.no_memory))
    ?? (conv.codex_profile ? await codexProfileRestartRefusal(ctx, conv as any) : null)
    ?? (conv.opencode_profile ? await opencodeProfileRestartRefusal(ctx, conv as any) : null)
    ?? (runsOnClaudeProfile(conv) ? claudeProfileMoveRefusal(conv, await deviceRow(ctx, conv.user_id, conv.owner_device_id), false) : null);
}

/** What a model pick changes on a profile session: "default" drops the profile
 *  model, and another pick is refused, since its ids are the provider's. */
export function claudeProfileModelPatch(
  conv: Pick<Doc<"conversations">, "claude_profile">,
  agentType: string,
  model: string,
): { claude_profile_model?: undefined } {
  if (!conv.claude_profile) return {};
  if (model === "default") return { claude_profile_model: undefined };
  if (modelAgentKey(agentType) === "claude") throw new Error("Can't change the model of a Claude provider profile session yet");
  return {};
}

/**
 * reconfigureSession's `claude_profile`: the row fields a profile pick (or
 * `null`, back to the default account) changes, and whether the call's `model`
 * is then the provider's id rather than a catalog key. Null when the call
 * names no profile. Whether the machine has the profile and the model is
 * checked by requireClaudeProfileRestart once the row is patched.
 */
export function claudeProfileReconfigure(
  agentType: string,
  args: { claude_profile?: string | null; model?: string },
): { patch: { claude_profile: string | undefined; claude_profile_model: string | undefined; model: string | undefined }; providerModel: boolean } | null {
  if (args.claude_profile === undefined) return null;
  if (args.claude_profile === null) return { patch: { claude_profile: undefined, claude_profile_model: undefined, model: undefined }, providerModel: false };
  if (modelAgentKey(agentType) !== "claude") throw new Error(CLAUDE_PROFILE_NOT_CLAUDE);
  const model = args.model && args.model !== "default" ? args.model : undefined;
  return { patch: { claude_profile: args.claude_profile, claude_profile_model: model, model }, providerModel: true };
}

/**
 * reconfigureSession's profile pick, whichever agent's. A session has one agent,
 * so two profile strings are refused. A `null` beside a string is one call that
 * switches agent while a profile is picked (the null clears the agent left, the
 * string sets the agent entered), so every patch applies and `model` is the
 * string side's.
 */
export function profileReconfigure(
  agentType: string,
  args: { claude_profile?: string | null; codex_profile?: string | null; opencode_profile?: string | null; model?: string },
): { patch: Record<string, string | undefined>; providerModel: boolean } | null {
  if ([args.claude_profile, args.codex_profile, args.opencode_profile].filter((p) => typeof p === "string").length > 1) throw new Error("Pick one profile at a time");
  const picks = [claudeProfileReconfigure(agentType, args), codexProfileReconfigure(agentType, args), opencodeProfileReconfigure(agentType, args)].filter((p) => p !== null);
  if (picks.length <= 1) return picks[0] ?? null;
  const picked = picks.find((p) => p.providerModel) ?? picks[picks.length - 1]!;
  return { patch: Object.assign({}, ...picks.filter((p) => p !== picked).map((p) => p.patch), picked.patch), providerModel: picked.providerModel };
}

/** Where a fork that keeps its source's profile runs: the source's own machine,
 *  refused before any row exists when it can't start it. Undefined for every
 *  other fork, which is routed as usual. */
export async function claudeProfileForkTarget(
  ctx: { db: any },
  forkerId: Id<"users">,
  source: Doc<"conversations">,
  agentType: string,
  cloudDeviceId: string | undefined,
): Promise<string | undefined> {
  if (agentType !== "claude" || !claudeProfileCarry(source, forkerId, agentType).claude_profile) return undefined;
  const deviceId = cloudDeviceId ?? source.owner_device_id;
  // Not requireClaudeProfileRestart: a source switched to another agent still holds the id, and the fork is the Claude one.
  const refusal = claudeProfileRefusal(await deviceRow(ctx, source.user_id, deviceId), "claude", source.claude_profile!, source.claude_profile_model);
  if (refusal) throw new Error(refusal);
  return deviceId;
}

/**
 * dispatch.createSession's model and effort: what the shared contract accepts
 * ("default" means none), stamped on the row so the badge is right from the
 * start. Returns what the start command takes.
 */
export async function stampLaunchModel(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  agentType: ConvexAgentType,
  opts: { model?: string; effort?: string },
): Promise<{ model?: string; effort?: string }> {
  const modelOpt = opts.model ? findModelOption(agentType, opts.model) : undefined;
  const effort = opts.effort && AGENT_MODEL_CONFIG[modelAgentKey(agentType)]?.efforts.includes(opts.effort) ? opts.effort : undefined;
  const model = modelOpt?.cliAlias ? modelOpt.key : undefined;
  if (model || effort) {
    await ctx.db.patch(conversationId, {
      ...(model ? { model: fromConvexAgentType(agentType) === "claude" ? `claude-${model}` : model } : {}),
      ...(effort ? { effort } : {}),
    });
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/**
 * Resume a session on one device. Targeted, so only that daemon acts:
 * untargeted, every daemon of the user's fetched it and had to decline via
 * the owner guard.
 */
export async function enqueueTargetedResume(ctx: { db: any }, userId: Id<"users">, conv: Doc<"conversations">, deviceId: string, projectPath: string | undefined): Promise<string> {
  return await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "resume_session" as const,
    args: JSON.stringify({
      session_id: conv.session_id,
      agent_type: localAgentTypeOf(conv.agent_type),
      conversation_id: conv._id,
      project_path: projectPath,
      ...claudeProfileResumeArgs(conv, userId),
      ...codexProfileResumeArgs(conv, userId),
      ...opencodeProfileResumeArgs(conv, userId),
    }),
    created_at: Date.now(),
    target_device_id: deviceId,
  });
}

/** A handoff does not carry a provider profile, so a Claude successor of a
 *  profile session would run on the default account. */
export function refuseClaudeProfileHandoff(source: { claude_profile?: string; codex_profile?: string; opencode_profile?: string } | undefined, agentType: string | undefined): void {
  refuseCodexProfileHandoff(source, agentType);
  refuseOpencodeProfileHandoff(source, agentType);
  if (source?.claude_profile && fromConvexAgentType(agentType) === "claude") {
    throw new Error("This session runs under a Claude provider profile, which a handoff can't carry yet. Start a new session under the profile.");
  }
}
