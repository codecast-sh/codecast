import { mutation } from "./functions";
import { liveRunMachineOf } from "./lib/runMachine";
import { isTeamOwnedConversation, recordViewerTriage } from "./lib/viewerTriage";
import { v } from "convex/values";
import { boundSessionsOf } from "./lib/taskOwner";
import { inheritLink } from "./lib/priorityLinkWrite";
import { getAuthUserId } from "@convex-dev/auth/server";
import { Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { policyWorkspaceOf, requireTeamPolicyAllows } from "./lib/teamPolicyGuard";
import { inheritedChildPrivacy, resolveCreationPrivacy } from "./privacy";
import { copyPrivacy } from "./lib/conversationVisibility";
import { admitSubagent, startSpawnedSession, type QueuedStart } from "./subagentFleet";
import { startQueuePlace } from "./workQueue";
import { checkoutInUseMessage, fireAndForgetBirthFields, fromConvexAgentType, isHostedAgentType, isReservedDevice, normalizeSubagentCaps, resolveAgentLaunch, spawnedCaps, toConvexAgentType, worktreeOfPath, type AgentDefinitionSpec, type CloudWorkspaceMode, type SubagentCaps } from "@codecast/shared/contracts";
import { resolveDefinitionFor } from "./agentDefinitions";
import { cloudSeedArg, cloudWorkspaceValidator, findSharedCheckoutOccupant, machineNamer, resolveCloudDevice } from "./cloudPlacement";
import { findConversationByAnyRef, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { listTeamMachines, refuseClaudeProfileHandoff, retainSessionCreator, sessionLaunchRunner } from "./sessionLaunch";
import { listSessionOwnerIds, ownersModelOn, ownPeerByItsSpawnersHuman } from "./sessionOwners";
import { actsForRole } from "@codecast/shared/contracts/sessionOwners";
import { roleOfConversation } from "./lib/actor";
import { actingPersonOf } from "./lib/userSend";
import { canAccessTask } from "./lib/access";
import { withStartBrief } from "./lib/startBrief";
import { addRoleHand, capsFor, roleHandsToday, roleStartsOnItsOwn, roleTokensToday } from "./lib/orgCaps";
import { atCap } from "@codecast/shared/contracts/orgCapacity";
import { applyHandoffLink, findHandoffSource, handoffChildFields, liveSeatRole } from "./handoff";
import { defaultDeviceFor } from "./newSessionDefaults";
import { applyFireAndForget } from "@codecast/shared/contracts/fireAndForget";
import { enqueuePendingMessage } from "./pendingMessages";
import { provisionalTitle } from "./lib/provisionalTitle";
import { resolveDeviceSelector, type DeviceSelectorRow } from "./lib/deviceSelector";
import { ownDevice } from "./lib/startQueue";
import { refuseMissingAgent } from "./lib/missingAgent";
import { accountSpawnProblem } from "./lib/spawnAccount";
import { poolMasks } from "./lib/poolLogins";

async function getAuthenticatedUserId(
  ctx: { db: any },
  apiToken?: string,
): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) return sessionUserId;
  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) return result.userId;
  }
  return null;
}

/** Is the machine a worker is being spawned from reserved for one job (devices.reserved_for)? */
async function spawnsFromReservedDevice(ctx: { db: any }, userId: Id<"users">, deviceId: string): Promise<boolean> {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
    .first();
  return !!device && isReservedDevice(device);
}

export async function resolveTaskSpawnDevice(
  ctx: { db: any },
  userId: Id<"users">,
  value: string,
): Promise<string> {
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const boxes = await listTeamMachines(ctx, userId);
  const id = resolveDeviceSelector(devices, value, boxes.map(({ device }) => device));
  if (!devices.some((d: DeviceSelectorRow) => d.device_id === id)) {
    throw new Error(`"${value}" is a team machine, and task spawns cannot run on a team machine yet. Pick one of your own devices.`);
  }
  return id;
}

/**
 * Resolve a `cast spawn --subagent [parent]` ref to the parent conversation.
 * The ref is whatever the calling session has on hand — its session UUID
 * (detectCurrentSessionId), a short_id, or a full conversation id — resolved
 * own-only: nesting a session under someone else's row would hide it from its
 * own spawner and surface it in a teammate's inbox tree.
 *
 * Throws on an unresolved ref instead of falling back to a first-class spawn:
 * the caller asked for a subagent, and silently landing a loose inbox card is
 * exactly the failure the flag exists to prevent.
 */
export async function resolveSpawnParent(
  ctx: { db: any },
  userId: Id<"users">,
  parentRef: string,
): Promise<{ parent_conversation_id: Id<"conversations">; is_subagent: true }> {
  const parent = await findConversationByAnyRef(ctx, parentRef, userId);
  if (!parent) {
    throw new Error(`Parent session "${parentRef}" not found among your sessions`);
  }
  // parent_conversation_id nests the row under its parent; is_subagent makes
  // it self-identify even before links resolve, same as the daemon's
  // transcript-asserted flag. It still runs its own process (runs_in_parent
  // false, written by spawnSessionCore).
  return { parent_conversation_id: parent._id, is_subagent: true };
}

// The create-and-start core shared by `cast spawn` and other "hand fresh work
// to a new session" callers (e.g. sending a call transcript to a new agent):
// conversation row + short_id, start_session enqueue, optional seeded first
// turn over the pending-message rail.
export async function spawnSessionCore(
  ctx: any,
  userId: Id<"users">,
  opts: {
    agentType?: "claude_code" | "codex" | "cursor" | "gemini" | "opencode" | "pi" | "grok" | "muse" | "antigravity";
    projectPath?: string;
    gitRoot?: string;
    // A name the caller already knows (a line station: "Prove · Advisor matching"). Kept
    // as given: neither the titler nor the daemon's announced title replaces it.
    title?: string;
    model?: string;
    effort?: string;
    ccAccount?: string;
    isolated?: boolean;
    worktreeName?: string;
    // A worktree that already exists on the target device (`cast spawn
    // --cloud` acquires it over SSH before creating the row): stamped on the
    // row so the header and the host list show it from the first frame.
    worktree?: { name: string; branch?: string; path?: string; seed?: { source: "checkout" | "origin_main"; base: string; branch?: string; dirty?: boolean; laptop_root?: string; device_id?: string; reason?: string } };
    // `cast spawn --cloud --shared`: the row is created PARKED on the host
    // (owner = the host, cloud_placement pending, no start, no seed) as the
    // atomic claim of its main checkout — the CLI then prepares the host and
    // places the row with the prompt. Refused here, before any insert, when
    // another alive session holds that checkout.
    cloudPark?: { deviceId: string; workspace: CloudWorkspaceMode; checkoutPath: string };
    // Team/privacy resolve from THIS path when project_path lives on another
    // machine — the directory mappings are keyed by the laptop's checkouts.
    privacyPath?: string;
    targetDeviceId?: string | null;
    // targetDeviceId is the person's saved default, not a choice: the work queue pins nothing.
    targetIsDefault?: boolean;
    // Nobody named targetDeviceId (StartQueueOpts.targetUnnamed). Absent = named, which is binding.
    targetUnnamed?: boolean;
    spawnerConversationId?: Id<"conversations">;
    subagentFields?: { parent_conversation_id: Id<"conversations">; is_subagent: true } | null;
    // `cast handoff --to` / handoff.start: the session this one continues. The
    // child is born linked and bound to the source's task/plan, the source is
    // patched to point forward and its state pinned done (handoff.applyHandoffLink).
    handoffFrom?: any;
    prompt?: string;
    // The caller's own words for the work, when `prompt` carries more (an
    // `--as` definition's system prompt in front): what names the row until
    // the titler does (lib/provisionalTitle). Absent = the prompt.
    brief?: string;
    // A resolved agent definition (`cast spawn --as`): the daemon applies its
    // tool policy and system prompt at launch; agent/model/effort were folded
    // into the fields above by resolveSpawnDefinition.
    definition?: AgentDefinitionSpec;
    // A worker under a parent (`cast spawn --subagent`): the machine it counts
    // against and the limits from the spawner's config (subagentFleet.ts).
    fleet?: { device: string | null; caps: SubagentCaps };
    // `cast spawn`: a brand-new session whose start may wait in the work
    // queue (workQueue.ts). A handoff continues running work and never waits.
    queueable?: boolean;
    // The machine a live run this session is a station of already runs on: found by the server (liveRunMachineOf).
    stationOfRunOn?: string;
    // An automatic spawn inside a mutation that does other work: a refusal marks only this row (enqueueStartSession).
    refusalAsSessionError?: boolean;
    // Merge this isolated worker's changes into its parent's checkout when it
    // finishes done.
    mergeBackOnDone?: boolean;
    // Who may read it, decided by the caller rather than the folder (a priority
    // session: its owner's alone, routed to its priority's team).
    privacy?: { team_id: Id<"teams"> | undefined; is_private: boolean; team_visibility?: "private"; auto_shared: undefined };
    // Needs no checkout (a priority session): a remote machine starts it in its home folder (QueuedStart homeOk).
    homeOk?: boolean;
    // A role starts it: under the session_owners feature, read on the NEW row
    // (it may land in another team than its spawner's), the account that
    // asked is the role's seat, not a person who wants it, so it gets no owner row.
    roleStarted?: boolean;
  },
): Promise<{ conversationId: Id<"conversations">; shortId: string; queued?: boolean; startQueuePlace?: number | null }> {
  const now = Date.now();
  const sessionId = crypto.randomUUID();
  const agentType = opts.agentType || "claude_code";
  const runnerUserId = await sessionLaunchRunner(ctx, userId, opts.targetDeviceId);

  const parent = opts.subagentFields ? await ctx.db.get(opts.subagentFields.parent_conversation_id) : null;
  // A role's seat handing off: the continuation becomes the seat
  // (handoff.applyHandoffLink), so it lands in the seat's workspace, not
  // wherever its folder's mapping would put a new session.
  const seatSource = opts.handoffFrom?.standing_role_id ? opts.handoffFrom : null;
  // A handoff's prompt retells its source, so the source caps the folder's answer.
  const byFolder = async () => {
    const wanted = await resolveCreationPrivacy(ctx, userId, opts.privacyPath || opts.gitRoot || opts.projectPath);
    return opts.handoffFrom ? copyPrivacy(ctx, opts.handoffFrom, wanted) : wanted;
  };
  const privacy =
    opts.privacy ??
    inheritedChildPrivacy(parent ?? seatSource, runnerUserId) ??
    (await byFolder());
  if (opts.cloudPark?.workspace === "shared") {
    // The device has to be the ROW OWNER's own wake-on-use host, checked here
    // the way every other cloud creator checks it (conversations.createConversation,
    // reconfigureSession, dispatch.createSession): the park writes
    // owner_device_id and claims a checkout, and an unchecked id would claim a
    // checkout on a machine nobody here owns.
    await resolveCloudDevice(ctx, runnerUserId, opts.cloudPark.deviceId);
    const occupant = await findSharedCheckoutOccupant(ctx, runnerUserId, opts.cloudPark.deviceId, { projectPath: opts.cloudPark.checkoutPath });
    if (occupant) throw new Error(checkoutInUseMessage(opts.cloudPark.checkoutPath, occupant));
  }

  const conversationId = await ctx.db.insert("conversations", {
    runs_in_parent: false,
    user_id: runnerUserId,
    ...(runnerUserId !== userId ? { author_user_id: userId } : {}),
    agent_type: agentType,
    session_id: sessionId,
    project_path: opts.projectPath,
    git_root: opts.gitRoot,
    // Without a name of its own, the session it continues (or the brief)
    // names it from its first frame, queued or not, until the titler runs.
    ...(opts.title
      ? { title: opts.title, title_is_custom: true, skip_title_generation: true }
      : provisionalTitle(opts.handoffFrom?.title, opts.brief ?? opts.prompt)),
    started_at: now,
    updated_at: now,
    message_count: 0,
    ...privacy,
    ...(opts.subagentFields ?? {}),
    ...(opts.spawnerConversationId ? { spawned_by_conversation_id: opts.spawnerConversationId } : {}),
    ...(opts.handoffFrom ? handoffChildFields(opts.handoffFrom) : {}),
    ...(opts.ccAccount ? { cc_account: opts.ccAccount } : {}),
    ...(opts.mergeBackOnDone ? { merge_back_on_done: true } : {}),
    ...(opts.worktree
      ? {
          worktree_name: opts.worktree.name,
          worktree_branch: opts.worktree.branch,
          worktree_path: opts.worktree.path,
          worktree_status: "active" as const,
          cloud_workspace: "isolated" as const,
          ...(opts.worktree.seed ? { cloud_seed: { ...opts.worktree.seed, at: now } } : {}),
        }
      : {}),
    ...(opts.cloudPark
      ? {
          owner_device_id: opts.cloudPark.deviceId,
          cloud_placement: "pending" as const,
          cloud_workspace: opts.cloudPark.workspace,
          cloud_checkout_path: opts.cloudPark.checkoutPath,
        }
      : {}),
    status: "active",
  });

  const shortId = conversationId.toString().slice(0, 7);
  const spawnerRow = opts.spawnerConversationId ? await ctx.db.get(opts.spawnerConversationId) : null;
  await ctx.db.patch(conversationId, { short_id: shortId });
  if (!(opts.roleStarted && await ownersModelOn(ctx, await ctx.db.get(conversationId)))) await retainSessionCreator(ctx, conversationId, userId, runnerUserId);
  // A worker or a handoff continues its source's work (lib/priorityLinks).
  await inheritLink(ctx, conversationId, opts.subagentFields?.parent_conversation_id ?? opts.handoffFrom?._id, runnerUserId);
  if (!opts.subagentFields) await ownPeerByItsSpawnersHuman(ctx, await ctx.db.get(conversationId), spawnerRow);
  if (opts.handoffFrom) {
    await applyHandoffLink(ctx, userId, opts.handoffFrom, { _id: conversationId, short_id: shortId, agent_type: agentType, model: opts.model });
  }
  // A parked row starts nowhere yet: the CLI places it (cloud.placeConversation)
  // with the prompt once the host has the checkout ready.
  if (opts.cloudPark) return { conversationId, shortId };

  // A session spawning through the CLI acts under the account it runs on; its
  // brief is from the person whose send started the turn it is working on.
  // Only a session the caller runs speaks for its turn, and a hosted child
  // takes input from its runner alone.
  const briefFrom = spawnerRow && spawnerRow.user_id === userId && !isHostedAgentType(agentType)
    ? actingPersonOf(spawnerRow, userId)
    : userId;
  const start: QueuedStart = {
    agentType: fromConvexAgentType(agentType),
    projectPath: opts.projectPath || opts.gitRoot,
    sessionId,
    isolated: opts.isolated,
    worktreeName: opts.worktreeName,
    model: opts.model,
    effort: opts.effort,
    ccAccount: opts.ccAccount,
    ...(opts.ccAccount ? { ccAccountRequired: true } : {}),
    createdAt: now,
    targetDeviceId: opts.targetDeviceId ?? null,
    ...(opts.targetUnnamed || opts.targetIsDefault ? { targetUnnamed: true } : {}),
    definition: opts.definition,
    ...(opts.homeOk ? { homeOk: true } : {}),
    // The cloud upgrade fires only when the spawner runs its own session
    // (runnerUserId === userId); a team agent box target keeps a plain start.
    callerUserId: String(userId),
    prompt: opts.prompt,
    ...(briefFrom !== userId ? { briefFromUserId: String(briefFrom) } : {}),
  };
  // A worker under a parent counts against the fleet's limits and may wait
  // for a slot (subagentFleet.ts); every other spawn starts now. Either start
  // may then wait in the work queue only when the caller says so.
  const queueable = !!opts.queueable && !opts.handoffFrom;
  if (opts.fleet && opts.subagentFields) {
    const { queued } = await admitSubagent(ctx, conversationId, runnerUserId, {
      device: opts.targetDeviceId ?? opts.fleet.device,
      caps: spawnedCaps(opts.fleet.caps, { device: opts.targetDeviceId ?? opts.fleet.device, spawnDevice: opts.fleet.device }),
      start: { ...start, queueable, ...(opts.stationOfRunOn ? { stationOfRunOn: opts.stationOfRunOn } : {}) },
    });
    return { conversationId, shortId, queued, startQueuePlace: await startQueuePlace(ctx, conversationId) };
  }
  await startSpawnedSession(ctx, runnerUserId, conversationId, start, { queueable, targetIsDefault: opts.targetIsDefault, stationOfRunOn: opts.stationOfRunOn, refusalAsSessionError: opts.refusalAsSessionError });

  return { conversationId, shortId, startQueuePlace: await startQueuePlace(ctx, conversationId) };
}


/** A spawn's definition with a flow station's subagents on it: a station with no definition of its own launches from
 *  one that carries only them. */
export function withSubagents(def: AgentDefinitionSpec | undefined, subagents: AgentDefinitionSpec["subagents"]): AgentDefinitionSpec | undefined {
  if (!subagents?.length) return def;
  return { ...(def ?? { name: "flow-station", description: "A flow station's session" }), subagents: [...(def?.subagents ?? []), ...subagents] };
}

/** `--as <name>`: fold a definition into a spawn's agent/model/effort (explicit
 *  values win) and hand the rest (tools, prompt, mode, worktree) to the daemon.
 *  Clients with no system prompt flag get the prompt prefixed to the seeded
 *  first turn instead, so the role is never silently dropped. */
export async function resolveSpawnDefinition(
  ctx: any,
  userId: Id<"users">,
  name: string | undefined,
  explicit: { agentType?: string; model?: string; effort?: string; prompt?: string; isolated?: boolean },
): Promise<{ agentType?: any; model?: string; effort?: string; prompt?: string; isolated?: boolean; mergeBack?: boolean; definition?: AgentDefinitionSpec }> {
  if (!name) return explicit;
  const def = await resolveDefinitionFor(ctx, userId, name);
  if (!def) throw new Error(`No agent definition named "${name}"`);
  const explicitAgent = explicit.agentType ? fromConvexAgentType(explicit.agentType) : undefined;
  const launch = resolveAgentLaunch(def, { agent: explicitAgent, model: explicit.model, effort: explicit.effort }, "claude");
  const promptViaFlag = launch.agent === "claude" || launch.agent === "pi";
  let prompt = explicit.prompt;
  if (!promptViaFlag && def.system_prompt?.trim()) {
    prompt = `${def.system_prompt.trim()}\n\n---\n\n${explicit.prompt ?? ""}`.trim();
  }
  return {
    agentType: toConvexAgentType(launch.agent),
    model: launch.model,
    effort: launch.effort,
    prompt,
    isolated: explicit.isolated || launch.isolated || undefined,
    mergeBack: launch.mergeBack,
    definition: def,
  };
}

// createSessionFromCli — start a fresh, inbox-visible session and optionally
// seed its first turn. The backend for `cast spawn`.
//
// This is the api_token-authenticated sibling of conversations.createQuickSession
// (the UI's "New Session" path): same team/privacy resolution + start_session
// enqueue, but it authenticates a CLI caller and delivers a first prompt so a
// running session can hand fresh work to the human's inbox. By default it does
// NOT set is_subagent / parent_conversation_id — that absence is what makes the
// new session land in the inbox as a first-class card. With `parent_session`
// (`cast spawn --subagent`) it stamps both, so the new session nests in the UI
// as a subagent row under its parent — a worker the parent session manages —
// while still running on any agent backend (codex, gemini, …).
export const createSessionFromCli = mutation({
  args: {
    api_token: v.optional(v.string()),
    prompt: v.optional(v.string()),
    agent_type: v.optional(
      v.union(
        v.literal("claude_code"),
        v.literal("codex"),
        v.literal("cursor"),
        v.literal("gemini"),
        v.literal("opencode"),
        v.literal("pi"),
        v.literal("grok"),
        v.literal("muse"),
        v.literal("antigravity"),
      ),
    ),
    project_path: v.optional(v.string()),
    git_root: v.optional(v.string()),
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    // Saved Claude account profile name (cast accounts token <name>); the
    // daemon sources that account's setup-token into the launch env.
    cc_account: v.optional(v.string()),
    isolated: v.optional(v.boolean()),
    worktree_name: v.optional(v.string()),
    // A worktree the CLI already acquired on the target device (--cloud).
    worktree_branch: v.optional(v.string()),
    worktree_path: v.optional(v.string()),
    // What that worktree started from (with worktree_path + worktree_name).
    cloud_seed: v.optional(cloudSeedArg),
    // Local git root for team/privacy resolution when project_path is remote.
    privacy_path: v.optional(v.string()),
    // `cast spawn --cloud --shared`: all three together park the row on the
    // host as the claim of its main checkout (see spawnSessionCore.cloudPark).
    cloud_device_id: v.optional(v.string()),
    cloud_workspace: v.optional(cloudWorkspaceValidator),
    cloud_checkout_path: v.optional(v.string()),
    // A device_id or label; routes start_session at that machine (see
    // resolveDeviceSelector).
    device: v.optional(v.string()),
    // The CLI filled `device` in with its own machine; nobody named it.
    device_default: v.optional(v.boolean()),
    // Any ref to one of the caller's own sessions (session UUID, short_id, or
    // conversation id). When set, the new session is created as a subagent row
    // nested under it (see resolveSpawnParent).
    parent_session: v.optional(v.string()),
    spawner_session: v.optional(v.string()),
    // `cast spawn --unattended`: nobody watches this run (isUnattendedConversation).
    unattended: v.optional(v.boolean()),
    // `cast spawn --stash`: born stashed (a stash survives trigger wakes,
    // isStashHidden), so it never shows in the inbox until it asks.
    stashed: v.optional(v.boolean()),
    // `cast spawn --ship`: fire and forget a change (startFireAndForget).
    fire_and_forget: v.optional(v.boolean()),
    // `cast spawn --one-brief`, a one_brief=true station: recovery never continues it (lib/recordsHold.ts keepsToBrief).
    one_brief: v.optional(v.boolean()),
    // `cast spawn --as <name>`: a definition in the caller's workspace.
    definition: v.optional(v.string()),
    // A flow station's subagents (`subagent_of=`): helpers its session may start, folded into the definition the
    // daemon launches from (claude `--agents`).
    subagents: v.optional(v.array(v.object({
      name: v.string(),
      description: v.string(),
      prompt: v.string(),
      model: v.optional(v.string()),
      tools: v.optional(v.array(v.string())),
    }))),
    // The line's review station (the-line.md L3): a task short id. The new
    // session is stamped review_of_task_id, never org_role_id, and counts
    // against the caps of the role doing the task's work.
    review_for_task: v.optional(v.string()),
    title: v.optional(v.string()),
    // `cast handoff --to` / handoff.start: any ref to a session the caller
    // runs or owns. The new session continues it: born with
    // handed_off_from_conversation_id and the source's task/plan binding, and
    // the source is patched forward and pinned done in this same mutation.
    handoff_from_session: v.optional(v.string()),
    // `cast spawn --subagent`: the spawner's fleet limits from its config and
    // the machine it runs on (subagentFleet.ts). Absent = the defaults.
    subagent_caps: v.optional(v.object({ per_session: v.optional(v.number()), per_machine: v.optional(v.number()) })),
    spawn_device_id: v.optional(v.string()),
    // `--merge-back` / `--no-merge-back`; absent = the definition decides.
    merge_back: v.optional(v.boolean()),
    // A workflow run's station (cli workflow/runner.ts): its hand starts at
    // once, never in the work queue, since the run's watch kills a hand that
    // reads quiet. Absent (an older CLI): the hand may queue.
    workflow_station: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) {
      throw new Error("Authentication failed: invalid token or session");
    }
    const handoffFrom = args.handoff_from_session ? await findHandoffSource(ctx, userId, args.handoff_from_session) : undefined;
    const asDef = await resolveSpawnDefinition(ctx, userId, args.definition, {
      agentType: args.agent_type,
      model: args.model,
      effort: args.effort,
      prompt: args.prompt,
      isolated: args.isolated,
    });
    refuseClaudeProfileHandoff(handoffFrom, asDef.agentType ?? args.agent_type);

    let targetDeviceId: string | null = null;
    let targetIsDefault = false;
    // Only `--device` and the machine a session continues on are named. An
    // older CLI does not say when it filled the machine in itself: named.
    let targetUnnamed = !!args.device && args.device_default === true;
    if (args.device) {
      const devices = await ctx.db
        .query("devices")
        .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
        .collect();
      const boxes = await listTeamMachines(ctx, userId);
      targetDeviceId = resolveDeviceSelector(devices, args.device, boxes.map(({ device }) => device));
    } else if (handoffFrom?.owner_device_id) {
      // A handoff continues the work where it ran: the source's checkout is
      // on its machine, and path routing alone can pick another machine that
      // merely shares the path shape (/home/ubuntu/...).
      targetDeviceId = handoffFrom.owner_device_id;
    } else if (args.spawn_device_id && !args.cloud_device_id && !args.cloud_seed && await spawnsFromReservedDevice(ctx, userId, args.spawn_device_id)) {
      // A worker of a session on a reserved machine is that machine's work:
      // path routing skips reserved machines, so name it.
      targetDeviceId = args.spawn_device_id;
    } else if (!args.parent_session && !args.worktree_path && !args.cloud_device_id && !args.cloud_seed) {
      // No machine named: the person's saved default, when it can take the
      // work now. A worker stays beside its spawner's checkout, and a
      // worktree or cloud start already names its machine.
      targetDeviceId = await defaultDeviceFor(ctx, userId, [args.git_root, args.project_path].filter((p): p is string => !!p));
      targetUnnamed = !!targetDeviceId;
      // Any machine with room may take it, unless it starts in a worktree:
      // that folder exists only where it was made, so the default stays a pin.
      targetIsDefault = !!targetDeviceId && !worktreeOfPath(args.project_path) && !worktreeOfPath(args.git_root);
    }

    const parentFields = args.parent_session
      ? await resolveSpawnParent(ctx, userId, args.parent_session)
      : null;
    const spawner = args.spawner_session
      ? (await findConversationByAnyRef(ctx, args.spawner_session, userId)) ?? (await runSpawnerOf(ctx, userId, parentFields?.parent_conversation_id, args.spawner_session))
      : null;
    // A role's standing session, or one of its hands, starting a hand: the
    // trust stage and the daily hand cap gate it (org-roles-standing.md T4).
    // Under the session_owners feature only a spawner that acts for the role
    // (shared actsForRole: its standing session, or a session it started and
    // still owns) starts a hand; a person's own session with a role among its
    // owners starts a plain worker. A hand whose spawner acts for the role is
    // the role's start (role_started), stamped on every team.
    // The gate reads the flag on the spawner, the role acting; who owns the
    // new session reads it on the new row (below). The card sweep's starts for
    // a session go through the same gate (gateStart).
    // A seat handing off starts the role's next seat, not a hand: the role
    // moves to it (handoff.applyHandoffLink), so it is neither gated nor filed under the role.
    const roleGate = handoffFrom && await liveSeatRole(ctx, handoffFrom) ? null : await gateStart(ctx, spawner);
    const roleStarted = !!roleGate?.roleStarted;
    // A hand is a worker of the session that started it: nested under it, so
    // its settle wakes that session (workerSettle.tellParent) and the session
    // reads and steers it like any worker. Its prompt is the spawner's brief,
    // as written. A workflow station names its run's session as its parent.
    const subagentFields = parentFields ?? (roleGate && spawner ? { parent_conversation_id: spawner._id as Id<"conversations">, is_subagent: true as const } : null);
    // A review hand is gated by the role whose work it judges, not filed
    // under it, so its verdict is recorded as its own. The role does not start
    // it: whoever started the run asking for the review started the work, so
    // the role's switch leaves it alone and only its status and limits apply.
    const review = args.review_for_task ? await resolveReviewTarget(ctx, userId, args.review_for_task) : null;
    if (review?.role) await gateRoleCaps(ctx, review.role, { review: true });

    let cloudPark: { deviceId: string; workspace: CloudWorkspaceMode; checkoutPath: string } | undefined;
    if (args.cloud_workspace === "shared") {
      if (!args.cloud_device_id || !args.cloud_checkout_path) {
        throw new Error("a shared cloud spawn needs cloud_device_id and cloud_checkout_path");
      }
      cloudPark = { deviceId: args.cloud_device_id, workspace: "shared", checkoutPath: args.cloud_checkout_path };
    }

    // `--account` takes the name this person was shown: a pooled copy of a login its sharer hides is listed under a label,
    // and the row (which the daemon reads) holds the stored name. A label that no longer names one account is refused.
    const spawnMasks = args.cc_account ? await poolMasks(ctx, userId) : null;
    const ccAccount = spawnMasks ? spawnMasks.unAccount(args.cc_account!, args.cloud_device_id ?? targetDeviceId) : args.cc_account;
    const { conversationId, shortId, queued, startQueuePlace: startPlace } = await spawnSessionCore(ctx, userId, {
      agentType: asDef.agentType ?? args.agent_type,
      projectPath: args.project_path,
      gitRoot: args.git_root,
      title: args.title,
      model: asDef.model,
      effort: asDef.effort,
      ccAccount,
      isolated: asDef.isolated,
      definition: withSubagents(asDef.definition, args.subagents),
      worktreeName: args.worktree_name,
      worktree: args.worktree_path && args.worktree_name
        ? { name: args.worktree_name, branch: args.worktree_branch, path: args.worktree_path, seed: args.cloud_seed }
        : undefined,
      cloudPark,
      privacyPath: args.privacy_path,
      targetDeviceId,
      targetIsDefault,
      targetUnnamed,
      subagentFields,
      spawnerConversationId: spawner?._id,
      handoffFrom,
      prompt: args.fire_and_forget ? applyFireAndForget(asDef.prompt ?? "", await personWords(ctx, userId)) : asDef.prompt,
      brief: args.prompt,
      // A worker joins the fleet when its spawner declares the fleet's limits
      // (`cast spawn --subagent` always does). A workflow station's hand is
      // nested under its run but paced by it, one station at a time, so it
      // never waits for a slot behind the machine's other workers.
      fleet: subagentFields && args.subagent_caps !== undefined ? { device: args.spawn_device_id ?? null, caps: normalizeSubagentCaps(args.subagent_caps) } : undefined,
      mergeBackOnDone: !!subagentFields && !!asDef.isolated && (args.merge_back ?? asDef.mergeBack ?? false),
      roleStarted,
      queueable: !args.workflow_station,
      // A station of a run already going on goes on where the run runs, a machine reserved for its records too. Found
      // from the run itself, never from the flag alone.
      ...(args.workflow_station ? { stationOfRunOn: await liveRunMachineOf(ctx, parentFields?.parent_conversation_id) } : {}),
    });
    // A cloud spawn (`cast spawn --cloud`) under a team policy with cloud
    // hosts off: refused after the insert, which the throw rolls back, so the
    // row's own workspace (resolved by the core) decides alongside the device.
    if (args.cloud_device_id || args.cloud_seed) {
      await requireTeamPolicyAllows(ctx, { workspace: policyWorkspaceOf("conversations", await ctx.db.get(conversationId)), apiToken: args.api_token }, "cloud_hosts_disabled");
    }
    await refuseMissingAgent(ctx, userId, conversationId, args.cloud_device_id ?? targetDeviceId);
    // A named account the machine cannot launch on refuses the spawn (the throw
    // rolls the rows back) instead of running on another login.
    if (args.cc_account && !args.cloud_device_id && !args.cloud_seed) {
      const row = await ctx.db.get(conversationId);
      const deviceId = row?.owner_device_id ?? targetDeviceId;
      const device = deviceId && row?.agent_type === "claude_code" ? await ownDevice(ctx, userId, deviceId) : null;
      const problem = device && accountSpawnProblem(device.cc_accounts, ccAccount!, Date.now());
      if (problem) throw new Error(`Not spawned on ${device.label ?? device.device_id}: ${spawnMasks ? spawnMasks.text(problem) : problem}`);
    }
    // A role's own hand takes no person owner from its run under the feature: it is the role's.
    if (subagentFields && !(roleStarted && await ownersModelOn(ctx, await ctx.db.get(conversationId)))) await inheritRunOwners(ctx, subagentFields.parent_conversation_id, conversationId);
    if (roleGate) await recordStart(ctx, roleGate, conversationId);
    if (args.unattended) await ctx.db.patch(conversationId, { unattended: true });
    if (args.one_brief) await ctx.db.patch(conversationId, { one_brief: true });
    if (args.fire_and_forget) await markFireAndForget(ctx, userId, conversationId);
    // A team-owned session keeps each person's stash on their own triage row, as `cast stash` writes it.
    else if (args.stashed) {
      const stash = { inbox_stashed_at: Date.now(), inbox_stash_hidden: true };
      if (await isTeamOwnedConversation(ctx, conversationId)) await recordViewerTriage(ctx, userId, conversationId, stash);
      else await ctx.db.patch(conversationId, stash);
    }
    if (review) {
      await ctx.db.patch(conversationId, { review_of_task_id: review.task._id });
      if (review.role) await countHand(ctx, review.role, conversationId);
    }
    // A peer (a plain `cast spawn`) takes its spawner's priority as a first guess (lib/priorityLinks inheritLink).
    if (spawner && !subagentFields && !handoffFrom && !review) {
      const row = await ctx.db.get(conversationId);
      if (row) await inheritLink(ctx, conversationId, spawner._id, row.user_id, { peer: true });
    }

    return {
      conversation_id: conversationId,
      short_id: shortId,
      parent_short_id: subagentFields
        ? subagentFields.parent_conversation_id.toString().slice(0, 7)
        : undefined,
      queued: queued || undefined,
      // Its place in the work queue (workQueue.ts) when its start waits for a machine with room.
      start_queue_place: startPlace ?? undefined,
      machine: await startMachine(ctx, conversationId),
    };
  },
});

/** The machine a new session was given to, and whether that host is still being prepared, when the start can still fail. */
async function startMachine(ctx: { db: any }, conversationId: Id<"conversations">): Promise<{ name: string; device_id: string; preparing?: true } | undefined> {
  const row = await ctx.db.get(conversationId);
  if (!row?.owner_device_id) return undefined;
  return {
    name: (await machineNamer(ctx, row.user_id))(row.owner_device_id) ?? row.owner_device_id.slice(0, 8),
    device_id: row.owner_device_id,
    ...(row.cloud_placement === "pending" ? { preparing: true as const } : {}),
  };
}

// ── Fire and forget (docs/architecture/fire-and-forget.md) ─────────────────
//
// A person hands a session a change and never sees it again unless it needs
// them. The row is born out of sight with the hide a Close the machine made
// leaves (shared fireAndForget.ts): every way a closed session comes back
// applies, done excepted, and while that hide holds it is in no list.

/** The person a brief names as having started the work. */
export async function personWords(ctx: { db: any }, userId: Id<"users">): Promise<string> {
  const user = await ctx.db.get(userId);
  return user?.name?.trim() || "A person";
}

/** Mark a new session fire and forget: nobody watches it, and it is born out of sight. */
export async function markFireAndForget(ctx: { db: any }, userId: Id<"users">, conversationId: Id<"conversations">): Promise<void> {
  const row = await ctx.db.get(conversationId);
  const hide = fireAndForgetBirthFields(row.started_at);
  // A team-owned session keeps each person's hide on their own triage row, as Close writes it.
  if (await isTeamOwnedConversation(ctx, conversationId)) {
    await recordViewerTriage(ctx, userId, conversationId, hide);
    await ctx.db.patch(conversationId, { fire_and_forget: true, unattended: true });
  } else {
    await ctx.db.patch(conversationId, { fire_and_forget: true, unattended: true, ...hide });
  }
}

/**
 * The composer's Ship it (dispatch createSession with `fire_and_forget`): the composer's own create, with every
 * launch pick on it, then the request with the brief queued as no person's send and the birth hide stamped, in that
 * order, since a send to a row already hidden would read as a wake. A replayed create finds the row marked and queues
 * nothing again.
 */
export async function createFireAndForget(
  ctx: any,
  userId: Id<"users">,
  opts: { first_message?: string; first_message_client_id?: string; first_message_images?: string[]; fire_and_forget?: boolean; project_path?: string; git_root?: string; [key: string]: unknown },
  create: (rest: Record<string, unknown>) => Promise<Id<"conversations">>,
): Promise<Id<"conversations">> {
  const { fire_and_forget: _flag, first_message, first_message_client_id, first_message_images, ...rest } = opts;
  const request = (first_message ?? "").trim() || (first_message_images?.length ? "Make the change the attached picture shows." : "");
  if (!request) throw new Error("Say what to change");
  if (!rest.project_path && !rest.git_root) throw new Error("Pick the project the change goes into");
  const conversationId = await create(rest);
  const row: any = await ctx.db.get(conversationId);
  if (row && !row.fire_and_forget) {
    await enqueuePendingMessage(ctx, row, userId, {
      // Started on a task: the task's brief under the request (withStartBrief), inside the fire-and-forget brief.
      content: applyFireAndForget(await withStartBrief(ctx, row, request), await personWords(ctx, userId)),
      ...(first_message_client_id ? { client_id: first_message_client_id } : {}),
      ...(first_message_images?.length ? { image_storage_ids: first_message_images as Id<"_storage">[] } : {}),
    });
    await markFireAndForget(ctx, userId, conversationId);
  }
  return conversationId;
}

// ── Hands under a role (org-roles-standing.md T4) ────────────────────────────
//
// The spawner's row says who is starting the session. A standing session or a
// hand acts for its role: the role must be active, starting work on its own
// (org-staffing.md S23.1), and under its daily hand limit. The new session is filed under the role (it
// reports to it and shows under it on the org page) and the cap counter
// advances. A person spawning from a plain terminal is unaffected.
// One decision for every start made for a session: its own spawn, and the
// readers the card sweep starts for it (cardRescue.ts).
export type RoleStart = { role: any; roleStarted: boolean };

/** The role a start by `spawner` counts for, and whether the role itself starts it. Null: no role's limits apply. */
export async function roleOfStart(ctx: { db: any }, spawner: any | null): Promise<RoleStart | null> {
  if (!spawner) return null;
  const roleStarted = actsForRole(spawner);
  if (!roleStarted && await ownersModelOn(ctx, spawner)) return null;
  const role = await roleOfConversation(ctx, spawner);
  return role ? { role, roleStarted } : null;
}

/** roleOfStart, refusing (by throwing) `count` starts the role may not make now. */
export async function gateStart(ctx: { db: any }, spawner: any | null, count = 1): Promise<RoleStart | null> {
  const start = await roleOfStart(ctx, spawner);
  if (start) await gateRoleCaps(ctx, start.role, { count });
  return start;
}

/** Counts a gated start and files the new session under its role; nobody watches it. */
export async function recordStart(ctx: { db: any }, start: RoleStart, conversationId: Id<"conversations">): Promise<void> {
  await recordHandStart(ctx, start.role, conversationId, start.roleStarted);
  await ctx.db.patch(conversationId, { unattended: true });
}

// The task a review hand judges and the role doing its work: the role of the
// task's owning session, else of the latest linked session that carries one.
// A hand that handed this task off and started its next task has moved its
// binding (lib/taskOwner.ts), yet the work under review is still its role's.
/**
 * The spawner a run's station names when the run executes on another account's machine (a role's run on the team's
 * line pool, orgLine.startRoleRun): the role's standing session, which the machine's account does not run. Accepted
 * only from the account the run runs as, nested under the run's own session, and only for the spawner that run names.
 */
async function runSpawnerOf(ctx: { db: any }, userId: Id<"users">, parentId: Id<"conversations"> | undefined, ref: string): Promise<any | null> {
  const parent = parentId ? await ctx.db.get(parentId) : null;
  const run = parent?.is_workflow_primary && parent.workflow_run_id ? await ctx.db.get(parent.workflow_run_id) : null;
  if (!run?.spawner_conversation_id || String(run.user_id) !== String(userId)) return null;
  return findConversationByAnyRefWhere(ctx, ref, (c) => String(c._id) === String(run.spawner_conversation_id));
}

/**
 * A run's sessions answer to whom the run answers. A session nested under a run's session takes that session's owners
 * other than its own runner: the seat's person, for a role's run on another account's machine. Their cards reach
 * that person, and the hand stays filed under the role (lib/orgOwnership reads the owner before the runner).
 */
async function inheritRunOwners(ctx: { db: any }, parentId: Id<"conversations">, childId: Id<"conversations">): Promise<void> {
  const parent = await ctx.db.get(parentId);
  if (!parent?.workflow_run_id) return;
  const child = await ctx.db.get(childId);
  for (const owner of await listSessionOwnerIds(ctx, parentId)) await retainSessionCreator(ctx, childId, owner, child.user_id);
}

async function resolveReviewTarget(ctx: { db: any }, userId: Id<"users">, shortId: string): Promise<{ task: any; role: any | null }> {
  const task = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first();
  if (!task || !(await canAccessTask(ctx, userId, task))) throw new Error(`Task not found: ${shortId}`);
  const bound = await boundSessionsOf(ctx, task);
  const linked = (await Promise.all([...(task.conversation_ids ?? [])].reverse().map((id: any) => ctx.db.get(id))))
    .filter((c: any) => c && String(c.review_of_task_id ?? "") !== String(task._id));
  for (const conv of [...bound, ...linked]) {
    const role = await roleOfConversation(ctx, conv);
    if (role) return { task, role };
  }
  return { task, role: null };
}

/** Why a role may not start `count` more sessions now, or null. `limit`: its day is used up, so the start is free again
 *  after midnight UTC; otherwise a person has to change something, a daily limit that `count` never fits included.
 *  `planned` are sessions the caller already starts for it, and `reads` keeps today's use, for a caller that asks about
 *  many starts at once. */
export async function startRefusal(
  ctx: { db: any },
  role: any,
  opts: { review?: boolean; count?: number; planned?: number; reads?: Map<string, Promise<number>> } = {},
): Promise<{ limit: boolean; message: string } | null> {
  const no = (message: string, limit = false) => ({ limit, message: `${role.name} (@${role.handle}) ${message}` });
  if (role.status === "paused") return no("is paused: no new hands until a person resumes it");
  if (role.status === "retired") return no("is retired");
  // Off, the role recommends and a person starts the work; it never asks a
  // person to change its own settings (S23.1), so the message names no verb.
  // A review hand is not the role's start, so the switch does not gate it.
  if (!opts.review && !roleStartsOnItsOwn(role)) return no("does not start work on its own; say in one line that this needs starting and recommend it");
  const now = Date.now();
  const caps = capsFor(role);
  const count = opts.count ?? 1;
  // A used-up day is worth waiting for only when a fresh one has room: no limit, whichever is judged first, rules the start out for good.
  const resets = count <= (caps.hands_per_day ?? Infinity) && (caps.tokens_per_day ?? Infinity) > 0;
  const used = (what: "hands" | "tokens", read: () => Promise<number>) => {
    const key = `${what}:${role._id}`;
    const known = opts.reads?.get(key) ?? read();
    opts.reads?.set(key, known);
    return known;
  };
  if (caps.hands_per_day != null && atCap(await used("hands", () => roleHandsToday(ctx, role, now)) + (opts.planned ?? 0) + count - 1, caps.hands_per_day)) {
    return no(`reached today's limit of ${caps.hands_per_day} hands; write one line in the brief, pin that you are waiting for tomorrow, and wait`, resets);
  }
  // Tokens are read only for a role with a token limit: their rows change with
  // every transcript sync, and a spawn that reads them races every station.
  if (caps.tokens_per_day != null && atCap(await used("tokens", () => roleTokensToday(ctx, role._id, now)), caps.tokens_per_day)) {
    return no("reached today's limit; write one line in the brief, pin that you are waiting for tomorrow, and wait", resets);
  }
  return null;
}

export async function gateRoleCaps(ctx: { db: any }, role: any, opts: { review?: boolean; count?: number } = {}): Promise<void> {
  const refusal = await startRefusal(ctx, role, opts);
  if (refusal) throw new Error(refusal.message);
}

// One row per hand, never a write to the role: concurrent spawns under one
// role all read the role row (lib/orgCaps addRoleHand).
async function countHand(ctx: { db: any }, role: any, conversationId: Id<"conversations">): Promise<void> {
  await addRoleHand(ctx, role._id, conversationId, Date.now());
}

// `roleStarted`: the role itself started it (a hand whose spawner acts for
// the role, or a line run), not a person's session filed under it.
export async function recordHandStart(ctx: { db: any }, role: any, conversationId: Id<"conversations">, roleStarted: boolean): Promise<void> {
  await countHand(ctx, role, conversationId);
  await ctx.db.patch(conversationId, { org_role_id: role._id, org_role_hold: "filed", ...(roleStarted ? { role_started: true } : {}) });
}

/** The first line of the briefing hands were started with until 2026-11-19;
 *  a session whose first message opens with it was started by a role's line
 *  (migrations:releaseFolderHeldSessions reads it for hands from before the
 *  `org_role_hold` stamp). */
export const HAND_BRIEFING_HEADER = "## You are a hand of ";
export const isHandBriefing = (text: string | null | undefined) => (text ?? "").trimStart().startsWith(HAND_BRIEFING_HEADER);
