// The start queue and the one writer that starts a session on a machine
// (enqueueStartSession). A leaf under devices.ts, workQueue.ts and
// machineResources.ts, which import each other through it: without it the
// three formed a cycle that every session writer loaded whole.
import type { QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { workspaceHasFeature } from "./teamFeatureGuard";
import { limitLeft, repin } from "./modelRoom";
import { startRank } from "./startQueueRank";
import { DEVICE_ONLINE_MS, pickOwnerDevice, type RoutableDevice, pathUnderRoot } from "../deviceRouting";
import { type AgentClientId, type AgentDefinitionSpec, type CloudStartFrom, type QueueDevice, type QueueSample, type QueueStart, checkoutInUseMessage, deviceWakesOnUse, findModelOption, fromConvexAgentType,isClosedSession, localAgentTypeOf, machineHoldRow, modelAgentKey, placeStart, queueKey, splitJoinedModelEffort, QUEUED_RESUME_REFUSAL, startNowDevice } from "@codecast/shared/contracts";
import { assertNotRegisterOnly } from "./registerOnly";
import { cloudPlacementNeeded, effectiveStartFrom, parkOnCloudHost, findSharedCheckoutOccupant, takePlainlyOnCloudHost, type ParkOpts } from "../cloudPlacement";
import { PIN_NEEDS_NEWER_DAEMON, claudeProfileStart, noMemoryDeviceProblem } from "../sessionLaunch";
import { codexProfileStart } from "../codexProfileLaunch";
import { opencodeProfileStart } from "../opencodeProfileLaunch";
import { activeTokenProfile } from "../ccAccountsShared";
import { accountOffStore } from "./spawnAccount";
import { restartSlotClock } from "./fleetSlots";
import { devicesOf, ownDevice } from "./ownDevice";
import { holdRowOf, leaveRefusal, takeRefusal } from "./machineChange";
import { keepRefusedWords, RecordsRefusal, recordsRefusalOn, refuseNewWorkOn } from "./recordsMachine";

export async function listResourceSnapshots(ctx: QueryCtx, userId: Id<"users">) {
  const rows = await ctx.db.query("machine_resources").withIndex("by_user", q => q.eq("user_id", userId)).take(100);
  const devices = await ctx.db.query("devices").withIndex("by_user_id", q => q.eq("user_id", userId)).collect();
  const ids = new Set(devices.map(d => d.device_id));
  return rows.filter(r => ids.has(r.device_id));
}

export type Ctx = { db: any };

export type StartOpts = Parameters<typeof enqueueStartSession>[2];

/** enqueueStartSession's opts that concern the work queue. */
export type StartQueueOpts = {
  // A brand-new session's first start (dispatch.createSession, `cast spawn`
  // through startSpawnedSession, tasks.spawnSessionForTask): with the
  // work_queue feature on it waits in the work queue until a machine has
  // room. Restarts, moves, handoffs and the queue's own starts never pass it.
  queueable?: boolean;
  // targetDeviceId is the person's saved default (`cast spawn` with no
  // --device), not a choice: the queued row is pinned to no machine, and the
  // default is its route only when no online machine that can run it has
  // reported recently (placeStart's normal route).
  targetIsDefault?: boolean;
  // Nobody named targetDeviceId: it is a default that filled in, so a cloud
  // placement on it may go to another host (cloudPlacement parkOnCloudHost).
  // Absent = named, which is binding. Implied by targetIsDefault, which a
  // default in a worktree folder does not get.
  targetUnnamed?: boolean;
  // The work queue's own start of a queued row (its drain, Start now).
  // Every other start for a row still in the queue updates what it will
  // start with instead (updateQueuedStart).
  fromStartQueue?: boolean;
};

export type Machine = { device: QueueDevice; sample: QueueSample | null; row: Doc<"devices">; report: Doc<"machine_resources">["snapshot"] | null };

/** The most queued rows one drain or list reads. */
export const QUEUE_READ = 200;

export function queuedRows(ctx: Ctx, userId: Id<"users">): Promise<Doc<"conversations">[]> {
  return ctx.db
    .query("conversations")
    .withIndex("by_user_start_queue", (q: any) => q.eq("user_id", userId).gte("start_queue_key", 0))
    .take(QUEUE_READ);
}

/** The user's machines as the room rule reads them, each with its latest resource sample. */
export async function machinesOf(ctx: Ctx, userId: Id<"users">, now: number): Promise<Machine[]> {
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const reports = new Map((await listResourceSnapshots(ctx as any, userId)).map((r) => [r.device_id, r.snapshot]));
  return devices.map((d) => ({
    row: d,
    report: reports.get(d.device_id) ?? null,
    sample: reports.get(d.device_id)?.sample ?? null,
    device: {
      device_id: d.device_id,
      online: now - d.last_seen < DEVICE_ONLINE_MS,
      is_remote: d.is_remote,
      reserved_for: machineHoldRow(d, devices).reserved_for,
      local_project_roots: d.local_project_roots,
      queue_started_at: d.queue_started_at,
    },
  }));
}

export function queueStartOf(conv: Doc<"conversations">): QueueStart {
  const start = conv.start_queue?.start ?? {};
  const paths = [start.gitRoot ?? conv.git_root, start.projectPath ?? conv.project_path].filter((p): p is string => !!p);
  return { paths, pinned: conv.start_queue?.device ?? null };
}

/** A killed, closed or completed session never starts from the queue. */
export function leftForGood(conv: Doc<"conversations">): boolean {
  return !!conv.inbox_killed_at || conv.status === "completed" || isClosedSession(conv);
}

/** Take a row out of the queue (a start, a kill, a close). */
export async function leaveStartQueue(ctx: Ctx, conv: { _id: Id<"conversations">; start_queue_key?: number } | null | undefined): Promise<void> {
  if (conv?.start_queue_key === undefined) return;
  await ctx.db.patch(conv._id, { start_queue_key: undefined, start_queue: undefined });
}

/**
 * Start one queued row on `device` (null: its normal route, or its pin).
 * The machine is stamped, so its next queued start waits
 * QUEUE_START_SPACING_MS. A start that refuses (the row's runtime moved to
 * another protocol, say) leaves the queue with the refusal as its error, so
 * one bad row never wedges the drain.
 */
export async function startQueued(ctx: Ctx, conv: Doc<"conversations">, device: string | null, machines: Machine[], now: number): Promise<Id<"daemon_commands"> | null> {
  const start = conv.start_queue!.start as StartOpts;
  // A row pinned to no machine is placed by the queue, not by a person.
  const targetUnnamed = !!start.targetUnnamed || conv.start_queue!.device === null;
  await leaveStartQueue(ctx, conv);
  // A fleet worker's start window begins now, not when it took its slot and
  // queued here (subagentFleet atRest).
  await restartSlotClock(ctx, conv, now);
  let commandId: Id<"daemon_commands"> | null = null;
  try {
    commandId = await enqueueStartSession(ctx, conv.user_id, {
      ...start,
      conversationId: conv._id,
      createdAt: now,
      targetDeviceId: device ?? start.targetDeviceId ?? null,
      targetUnnamed,
      fromStartQueue: true,
    });
  } catch (err) {
    await ctx.db.patch(conv._id, { session_error: err instanceof Error ? err.message : String(err), updated_at: now });
    // Out of the queue and owned by no machine, its waiting messages would be any machine's to claim, and a claim
    // starts the session: refused for a machine reserved for its records, they stay on the row, undeliverable.
    if (err instanceof RecordsRefusal) await keepRefusedWords(ctx, conv._id);
    return null;
  }
  const m = device ? machines.find((x) => x.device.device_id === device) : undefined;
  if (m) {
    await ctx.db.patch(m.row._id, { queue_started_at: now });
    m.device.queue_started_at = now;
  }
  return commandId;
}

/**
 * Whether the work queue holds this person's new sessions: the work_queue
 * feature on in one of their workspaces, unless they turned it off for
 * themselves (Settings, `ui.work_queue: false` on their client_state). Every
 * gate reads this, so an opt-out also starts whatever is still waiting.
 */
export async function workQueueOn(ctx: Ctx, userId: Id<"users">): Promise<boolean> {
  const state = await ctx.db.query("client_state").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).first();
  if (state?.ui?.work_queue === false) return false;
  return workspaceHasFeature(ctx, { user_id: userId }, "work_queue");
}

/**
 * Start every queued row a machine has room for, top of the queue first.
 * With the feature off, every row still waiting starts on its normal route,
 * so turning the feature off never strands one. Returns each started row's
 * start_session command.
 */
export async function drainStartQueue(ctx: Ctx, userId: Id<"users">, now = Date.now()): Promise<Map<string, Id<"daemon_commands"> | null>> {
  const started = new Map<string, Id<"daemon_commands"> | null>();
  const rows = await queuedRows(ctx, userId);
  if (rows.length === 0) return started;
  const on = await workQueueOn(ctx, userId);
  const machines = await machinesOf(ctx, userId, now);
  for (const conv of rows) {
    // One row that throws leaves the queue with its error; the rest still drain.
    try {
      if (leftForGood(conv)) { await leaveStartQueue(ctx, conv); continue; }
      // A migration fence: the move owns the row until it lands or fails.
      if (conv.migration) continue;
      const placement = on ? placeStart(queueStartOf(conv), machines, now) : { start: true as const, device: null };
      if (!placement.start) continue;
      started.set(String(conv._id), await startQueued(ctx, conv, placement.device, machines, now));
    } catch (err) {
      await leaveStartQueue(ctx, conv);
      await ctx.db.patch(conv._id, { session_error: err instanceof Error ? err.message : String(err), updated_at: now });
    }
  }
  return started;
}

/**
 * Called by enqueueStartSession for a queueable start with the feature on:
 * file the row under its frozen rank, then drain, which starts it at once
 * when a machine has room (or no online machine that can run it has reported
 * recently, so none can hold it back).
 * Returns its start_session command, or null while it waits.
 */
export async function joinStartQueue(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, opts: StartOpts): Promise<Id<"daemon_commands"> | null> {
  const now = Date.now();
  const rank = await startRank(ctx, conv);
  const start = storedStart(opts);
  await ctx.db.patch(conv._id, {
    start_queue_key: queueKey(rank, now),
    start_queue: { at: now, rank, device: opts.targetIsDefault ? null : opts.targetDeviceId ?? null, start },
  });
  // A bad row elsewhere in the queue must never make a new create throw.
  try {
    const started = await drainStartQueue(ctx, userId, now);
    return started.get(String(conv._id)) ?? null;
  } catch (err) {
    console.error("work queue drain failed while a session queued", err);
    return null;
  }
}

/** enqueueStartSession's queue step: a queueable start with the feature on joins the queue (its command, or null while it waits); undefined when it starts as usual. */
export async function joinIfQueueable(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations"> | null, opts: StartOpts): Promise<Id<"daemon_commands"> | null | undefined> {
  if (!opts.queueable || !conv || !(await workQueueOn(ctx, userId))) return undefined;
  return joinStartQueue(ctx, userId, conv, opts);
}

/** A start's opts as the queue stores them: plain data, undefined fields dropped, ids as strings. */
export function storedStart(opts: StartOpts): Record<string, any> {
  const { queueable: _q, createdAt: _c, conversationId: _id, fromStartQueue: _f, targetIsDefault: _d, ...rest } = opts;
  return JSON.parse(JSON.stringify(rest));
}

/**
 * A start asked for a row still waiting in the queue (a model, effort or
 * folder change through reconfigureSession, a project switch): the row keeps
 * its place and the drain starts it with these opts laid over the stored
 * ones. Starting it here would run it past the queue without its prompt.
 */
export async function updateQueuedStart(ctx: Ctx, conv: Doc<"conversations">, opts: StartOpts): Promise<null> {
  const update = storedStart(opts);
  // Only a real machine re-pins: reconfigureSession sends null for "no pick", which must not unpin.
  if (!update.targetDeviceId) delete update.targetDeviceId;
  const start = { ...conv.start_queue!.start, ...(update.targetDeviceId ? { targetUnnamed: false } : {}), ...update };
  await ctx.db.patch(conv._id, { start_queue: { ...conv.start_queue!, start, device: update.targetDeviceId ?? conv.start_queue!.device } });
  return null;
}

/**
 * A person moved a row that is still waiting to start onto `deviceId` (Run
 * here, a reassign or reparent, `cast remote move`): it starts there now, as
 * Start now would, never as a resume of a session that never ran. Null when
 * the row is not in the queue, so the caller moves it as before.
 */
export async function startQueuedOn(
  ctx: Ctx,
  id: Id<"conversations">,
  deviceId: string | null,
  extra: { start?: Record<string, unknown>; requestId?: string } = {},
): Promise<{ commandId: Id<"daemon_commands"> | null } | null> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(id);
  if (!conv?.start_queue || conv.start_queue_key === undefined) return null;
  if (leftForGood(conv)) {
    await leaveStartQueue(ctx, conv);
    return { commandId: null };
  }
  const row = {
    ...conv,
    start_queue: {
      ...conv.start_queue,
      start: { ...conv.start_queue.start, ...(deviceId ? { targetUnnamed: false } : {}), ...JSON.parse(JSON.stringify(extra.start ?? {})) },
      ...(deviceId ? { device: deviceId } : {}),
    },
  };
  const now = Date.now();
  const machines = await machinesOf(ctx, conv.user_id, now);
  // No machine named: Start now's choice (its pin, else the freest machine that can run it, else its normal route).
  const device = deviceId ?? startNowDevice(queueStartOf(row), machines);
  // A person's start or move to a machine reserved for its records is refused, and the row stays in the queue.
  if (device !== conv.owner_device_id) await refuseNewWorkOn(ctx, conv.user_id, device);
  const commandId = await startQueued(ctx, row, device, machines, now);
  // The move's request id rides the start, so a replayed move finds it instead of moving again.
  if (commandId && extra.requestId) await ctx.db.patch(commandId, { request_id: extra.requestId });
  return { commandId };
}

/**
 * A session moved to `deviceId` (performMoveSessionToDevice): a row still in
 * the queue starts there (startQueuedOn). A foreground `cast resume`
 * (`resume` false: the CLI runs the agent itself) is refused, since the drain
 * would start a second. Null when the row is not queued.
 */
export async function startQueuedOnMove(ctx: Ctx, conv: Doc<"conversations">, deviceId: string, resume: boolean | undefined, projectPath: string | undefined): Promise<{ commandId: Id<"daemon_commands"> | null } | null> {
  if (conv.start_queue_key === undefined) return null;
  if (resume === false) throw new Error(QUEUED_RESUME_REFUSAL);
  return startQueuedOn(ctx, conv._id, deviceId, { start: { projectPath } });
}

/**
 * A restart, repair or resume asked for a row still waiting in the work queue
 * (`cast restart`, `cast resume --tmux`, the header's Restart, a context
 * recovery, a role's seat): a session that never ran has nothing to kill or
 * resume, and a resume would bring it up beside the drain's later start. It
 * starts now instead: on its pin, else the machine the caller named, else
 * Start now's choice. Null when the row is not queued.
 */
export async function startQueuedForResume(
  ctx: Ctx,
  id: Id<"conversations">,
  opts: { device?: string | null; requestId?: string; start?: Record<string, unknown> } = {},
): Promise<{ commandId: Id<"daemon_commands"> | null } | null> {
  const conv: Doc<"conversations"> | null = await ctx.db.get(id);
  if (conv?.start_queue_key === undefined) return null;
  return startQueuedOn(ctx, id, conv.start_queue?.device ?? opts.device ?? null, { requestId: opts.requestId, start: opts.start });
}

/**
 * DB-backed wrapper around {@link pickOwnerDevice}: loads the user's devices and
 * delegates the (pure) routing decision. Used to target `start_session` at one
 * machine instead of letting every daemon race it.
 */
export async function resolveOwnerDevice(
  ctx: { db: any },
  userId: Id<"users">,
  opts: {
    projectPath?: string | null;
    gitRoot?: string | null;
    ownerDeviceId?: string | null;
    targetDeviceId?: string | null;
  },
): Promise<string | null> {
  const devices = await devicesOf(ctx, userId);
  return pickOwnerDevice(devices as RoutableDevice[], opts, Date.now());
}

// Which model a launch carries, and whether somebody chose it. A row's `model`
// is a pick, the agent's own report, or the person's synced default
// (users.default_models) that a launch stamped. Only the last is marked on the
// commands that carry it: the daemon alone knows its Codex provider, and a
// default may name a model that provider lacks (cli codexDefaultModel.ts).

type Stamped = { model?: string; model_from_default?: string };

/** The launch option key a conversation's stamped model names ("claude-opus"
 *  → "opus"), or undefined when the stamp is no launchable option and the
 *  launch should fall back to the user's default. */
export function launchModelKeyOf(agentType: string | null | undefined, model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const agent = agentType || "claude_code";
  const agentKey = modelAgentKey(agent);
  const joined = splitJoinedModelEffort(agent, model);
  const raw = joined ? joined.model : model;
  const key = agentKey === "claude" && raw.startsWith("claude-") ? raw.slice("claude-".length) : raw;
  const opt = findModelOption(agent, key);
  return opt?.cliAlias ? opt.key : undefined;
}

/** Whether `model` (a stamp or its option key) is the row's model and got there
 *  from the person's synced default, not from a pick or the agent's own report. */
export function modelIsFromDefault(conv: Stamped, model: string | undefined): boolean {
  if (!model || !conv.model_from_default || conv.model !== conv.model_from_default) return false;
  return model === conv.model || `claude-${model}` === conv.model;
}

/** The row's model for a new row to start on: undefined when it is only the
 *  synced default, so that start fills the default in, and marks it, itself. */
export function carriedModel(conv: Stamped, fallback?: string): string | undefined {
  return modelIsFromDefault(conv, conv.model) ? undefined : conv.model ?? fallback;
}

/** A command's `model`, with its mark. An undefined mark is written out so that
 *  a named model merged over a queued default drops the default's. */
export function commandModelArgs(conv: Stamped, model: string | undefined): { model?: string; model_default?: true } {
  return model === undefined ? {} : { model, model_default: modelIsFromDefault(conv, model) ? true : undefined };
}

/**
 * Start a session on a cloud host someone picked, or a default that is one: the one writer for every such pick. A laptop
 * prepares the host and places the row (parkOnCloudHost), except when no laptop that has the folder can: then an online
 * host takes the start as it is, in a worktree of its own unless the shared checkout was asked for. `launch` adds what
 * the caller knows beyond the row, or has just changed.
 */
export async function startOnCloudHost(
  ctx: Ctx,
  userId: Id<"users">,
  conv: Doc<"conversations">,
  hostId: string,
  opts: ParkOpts = {},
  launch: Partial<StartOpts> = {},
): Promise<Id<"daemon_commands"> | null> {
  const took = await takePlainlyOnCloudHost(ctx, userId, conv, hostId, opts);
  if (took === "laptop") return await parkOnCloudHost(ctx, userId, conv, hostId, opts);
  if (took === "busy") return null;
  const gitRoot = opts.gitRoot ?? conv.git_root;
  const model = launchModelKeyOf(conv.agent_type, conv.model);
  const workspace = opts.workspace ?? conv.cloud_workspace;
  return await enqueueStartSession(ctx, userId, {
    conversationId: conv._id,
    agentType: fromConvexAgentType(conv.agent_type),
    projectPath: opts.projectPath ?? conv.project_path ?? gitRoot,
    gitRoot,
    sessionId: conv.session_id,
    ...(model ? { model } : {}),
    ...(conv.effort ? { effort: conv.effort } : {}),
    ...(conv.cc_account ? { ccAccount: conv.cc_account, ccAccountAuto: conv.cc_account_auto === true } : {}),
    ...launch,
    isolated: workspace !== "shared",
    startFrom: effectiveStartFrom(workspace, opts.startFrom, conv.cloud_start_from),
    targetDeviceId: hostId,
    targetIsDefault: false,
    // It is decided: no second look at placement, and a host that was picked is not queued for.
    callerUserId: undefined,
    queueable: false,
  });
}

/**
 * Enqueue a `start_session` command routed to the device that owns the session,
 * and stamp that ownership on the conversation so it stays in sync with routing.
 * Single chokepoint for every start_session producer — replaces ad-hoc inserts
 * so the targeting/ownership logic can never drift between call sites.
 */
export async function enqueueStartSession(
  ctx: { db: any },
  userId: Id<"users">,
  opts: {
    conversationId: Id<"conversations">;
    agentType: AgentClientId;
    projectPath?: string | null;
    gitRoot?: string | null;
    // The machine the user picked by hand. Honoured whether or not it is
    // online: an offline pick queues the start for that machine. Routing never
    // substitutes another machine for a pick.
    targetDeviceId?: string | null;
    sessionId?: string;
    isolated?: boolean;
    worktreeName?: string;
    /** Set by startOnCloudHost: the host fetches origin and starts from its default branch (cli freshStart.ts), and says
     *  so when a checkout was asked for, which no laptop was there to send. Older daemons start from the host's checkout. */
    startFrom?: CloudStartFrom;
    prompt?: string;
    createdAt?: number;
    // Per-session launch overrides (shared-contract option key + effort level).
    // The daemon maps them to agent flags (claude --model/--effort, codex -m/-c);
    // they ride the payload so old daemons just ignore them.
    model?: string;
    effort?: string;
    // Saved Claude account profile to launch on (the daemon sources its setup-token file).
    ccAccount?: string;
    ccAccountAuto?: boolean; // a pin the machine kept, not a person: yields when spent (chooseLaunchAccount)
    ccAccountRequired?: boolean; // a new spawn named ccAccount: the daemon refuses rather than fall back
    // Stable-context launch prefs from the new-session page: override the
    // machine's stable mode for this session ("off" suppresses injection) and
    // drop specific feed cards. Same ride-along contract as model/effort.
    stableMode?: string;
    stableExclude?: string[];
    // A resolved agent definition: tool policy, system prompt, mode and
    // worktree, applied by the daemon after the argv allowlist (the prompt
    // rides a file). Same ride-along contract: old daemons ignore it.
    definition?: AgentDefinitionSpec;
    // Needs no checkout: a remote machine runs it in its home folder instead of
    // staying silent on a start that names no folder (daemon start_session).
    homeOk?: boolean;
    // The HUMAN behind this launch, when known (createQuickSession,
    // dispatch.createSession, spawnSessionCore, reconfigureSession). The cloud
    // upgrade below runs only when it equals the runner: a team agent box's
    // runner is its bot, and parking a teammate's box spawn would strand it.
    callerUserId?: Id<"users"> | null;
    // Set by the server alone (spawn.ts), never from a caller's word: the machine a live run this session is a
    // station of already runs on. A station there goes on on a machine reserved for its records.
    stationOfRunOn?: string;
    // An automatic start inside a mutation that does other work too: a machine reserved for its records costs only this
    // row, marked with session_error as the queue's draw does, rather than taking the whole mutation back. Called with
    // the refusal, so the caller sends nothing after it (startSpawnedSession's first message).
    onRefusal?: (refusal: string) => void;
  } & StartQueueOpts,
): Promise<Id<"daemon_commands"> | null> {
  const conv = await ctx.db.get(opts.conversationId);
  assertNotRegisterOnly(conv, "a registered session can't be started");
  // A quiescing/fenced conversation's runtime belongs to the execution
  // coordinator; emitting a legacy start here would spawn a second, unmanaged
  // runtime beside the coordinator's binding (split-brain via the start
  // channel). The daemon re-checks on delivery for commands that were already
  // queued when the fence transitioned.
  if (conv?.execution_protocol_state) {
    throw new Error(
      `EXECUTION_PROTOCOL_LEGACY_START_REFUSED: conversation is ${conv.execution_protocol_state}`,
    );
  }
  // A hosted conversation runs in this backend; no machine starts it.
  localAgentTypeOf(conv?.agent_type);
  localAgentTypeOf(opts.agentType);
  // A queued row a person sends to a machine reserved for its records is refused, and stays in the queue as it was.
  if (conv?.start_queue_key !== undefined && !opts.fromStartQueue) {
    if (opts.targetDeviceId !== conv.owner_device_id) await refuseNewWorkOn(ctx, userId, opts.targetDeviceId);
    return await updateQueuedStart(ctx, conv, opts);
  }
  const projectPath = opts.projectPath ?? conv?.project_path ?? null;
  const gitRoot = opts.gitRoot ?? conv?.git_root ?? null;

  // A row parked on the cloud host receives no start_session: the laptop's
  // `cast cloud start` places it, and placement re-reads the row's model /
  // agent / effort — so whatever the caller just patched rides placement.
  // Starting it here would either run it on the host's MAIN checkout (host
  // online) or re-home it to a laptop while cloud_placement stays pending.
  if (conv?.cloud_placement === "pending") return null;

  // A held machine (kept for its records, or switched off on purpose) keeps its
  // sessions, so their starts wait there and the row says why. A start named
  // for another machine sends nothing; one that names none goes to its owner,
  // which runs it as before when it is up. Messages stay queued for the owner.
  const owner = conv?.owner_device_id ? await ownDevice(ctx, userId, conv.owner_device_id) : null;
  const stays = leaveRefusal(await holdRowOf(ctx, owner));
  if (stays && conv) {
    const elsewhere = !!opts.targetDeviceId && opts.targetDeviceId !== owner.device_id;
    if (elsewhere || Date.now() - owner.last_seen >= DEVICE_ONLINE_MS) {
      await ctx.db.patch(opts.conversationId, { session_error: `This session waits to start: ${stays}`, updated_at: Date.now() });
    }
    if (elsewhere) return null;
  }
  // Nor does a start named for a held machine take a session another one has.
  const barred = conv && opts.targetDeviceId ? await takeRefusal(ctx, conv, opts.targetDeviceId) : null;
  if (barred) {
    await ctx.db.patch(opts.conversationId, { session_error: `This session stays where it is: ${barred}`, updated_at: Date.now() });
    return null;
  }

  // Refused as thrown, or as this row's session_error for an automatic start (onRefusal).
  const refused = async (device: string | null | undefined): Promise<boolean> => {
    const refusal = await recordsRefusalOn(ctx, userId, device);
    if (!refusal) return false;
    if (!opts.onRefusal || !conv) throw new RecordsRefusal(refusal);
    await ctx.db.patch(conv._id, { session_error: refusal, updated_at: Date.now() });
    opts.onRefusal(refusal);
    return true;
  };

  // The one place a dropdown-targeted launch from ANY client (mobile, `cast
  // spawn --device "Cloud Linux"`, the composer's reconfigure) is upgraded to
  // cloud placement: the runner's own wake-on-use host, a laptop folder, the
  // caller being the runner. The shared predicate decides; never throws for
  // lack of an online laptop (the row parks and the next laptop heartbeat
  // prepares it).
  if (opts.callerUserId && opts.callerUserId === userId) {
    const cloudTarget = await cloudPlacementNeeded(ctx, {
      callerUserId: opts.callerUserId,
      runnerUserId: userId,
      conv,
      targetDeviceId: opts.targetDeviceId,
      paths: [gitRoot, projectPath],
    });
    if (cloudTarget && conv) {
      // Asked here first: parkOnCloudHost refuses by throwing, which would take back an automatic start's whole mutation.
      if (cloudTarget.device_id !== conv.owner_device_id && await refused(cloudTarget.device_id)) return null;
      return await startOnCloudHost(ctx, userId, conv, cloudTarget.device_id, { projectPath, gitRoot, machineDefault: !!(opts.targetUnnamed || opts.targetIsDefault) }, opts);
    }
  }

  // A start that names the machine is refused before it joins the queue; a default may queue, and the queue picks another.
  if (opts.targetDeviceId && !opts.targetIsDefault && opts.targetDeviceId !== conv?.owner_device_id && opts.targetDeviceId !== opts.stationOfRunOn && await refused(opts.targetDeviceId)) return null;
  // A default that is such a machine is left out of a start that queues, so the queue routes it as usual.
  const defaultRefused = opts.targetIsDefault && opts.queueable && !!(await recordsRefusalOn(ctx, userId, opts.targetDeviceId));
  const joined = await joinIfQueueable(ctx, userId, conv, { ...opts, projectPath, gitRoot, ...(defaultRefused ? { targetDeviceId: null, targetIsDefault: false } : {}) });
  if (joined !== undefined) return joined;

  const target = await resolveOwnerDevice(ctx, userId, {
    projectPath,
    gitRoot,
    ownerDeviceId: conv?.owner_device_id ?? null,
    // A profile lives on one machine, so a restart stays on the owner rather than following a live checkout.
    targetDeviceId: (stays ? owner.device_id : opts.targetDeviceId) ?? ((opts.agentType === "claude" && conv?.claude_profile) || (opts.agentType === "codex" && conv?.codex_profile) || (opts.agentType === "opencode" && conv?.opencode_profile) ? conv.owner_device_id : null) ?? null,
  });

  // Nothing new starts on a machine reserved for its records (lib/recordsMachine): a session that already lives there
  // restarts, and so does a station of a run already going on there. Thrown, so the mutation takes back the row it
  // made for the start.
  if (target && target !== conv?.owner_device_id && target !== opts.stationOfRunOn && await refused(target)) return null;

  // A session without memory goes only to a machine whose daemon says it can start one (sessionLaunch.ts). A caller sees the
  // refusal and nothing is queued or kept; a start taken from the work queue has no caller, so its row says why.
  const old = await noMemoryDeviceProblem(ctx, userId, target, conv?.no_memory);
  if (old) {
    if (!opts.fromStartQueue) throw new Error(old);
    await ctx.db.patch(opts.conversationId, { session_error: old, updated_at: Date.now() });
    return null;
  }

  // A start that lands in a folder of the cloud host's OWN roots (the
  // predicate calls it native, so nothing parks it) works in the checkout as
  // it stands, beside any moved sessions, but never in a checkout a shared
  // cloud session holds on its own branch: the two would fight over one
  // working tree. Refused as an error on the row, never a start.
  if (target && conv) {
    const path = projectPath ?? gitRoot;
    const targetDevice = await ownDevice(ctx, userId, target);
    if (path && targetDevice && deviceWakesOnUse(targetDevice)
      && (targetDevice.local_project_roots ?? []).some((r: string) => pathUnderRoot(path, r))) {
      const occupant = await findSharedCheckoutOccupant(ctx, userId, target, { projectPath: path, excludeId: opts.conversationId.toString(), merging: true });
      if (occupant) {
        await ctx.db.patch(opts.conversationId, { session_error: checkoutInUseMessage(path, occupant), updated_at: Date.now() });
        return null;
      }
    }
  }

  const profiled = await claudeProfileStart(ctx, userId, conv, opts.agentType, target) ?? await codexProfileStart(ctx, userId, conv, opts.agentType, target) ?? await opencodeProfileStart(ctx, userId, conv, opts.agentType, target);
  if (profiled?.refused) return null;
  // A trigger's pin holds for the run's whole life (cc_pin_fixed): a restart (project, agent, reconfigure, handoff)
  // starts on the pinned account or profile, and an agent that cannot hold the pin is refused, never run unpinned. So is a
  // machine whose daemon does not know such pins: it would move a pooled one to the account its store is on. With no
  // machine to route to the start goes to whichever daemon asks first, which may be one of those.
  const fixedPin = fixedPinOf(conv);
  const fixedRefusal = fixedPinRefusal(conv, opts.agentType)
    ?? (fixedPin && !(target && (await ownDevice(ctx, userId, target))?.run_pins) ? PIN_NEEDS_NEWER_DAEMON : null);
  if (fixedRefusal) {
    await ctx.db.patch(opts.conversationId, { session_error: fixedRefusal, updated_at: Date.now() });
    return null;
  }

  // Keep ownership in lockstep with routing: the machine we route to becomes the
  // owner, which also lets a live device reclaim a session whose prior owner went
  // offline (resolveOwnerDevice already skips offline owners).
  if (target && conv && conv.owner_device_id !== target) {
    await ctx.db.patch(opts.conversationId, { owner_device_id: target });
  }

  // Codecast-owned model default: a launch with no explicit per-session pick
  // falls back to the user's default for this client (users.default_models),
  // so every managed session gets an explicit launch flag and the agent's own
  // saved default — a file any /model one-shot can rewrite — never decides
  // what a codecast session runs. Resolved here, the single start_session
  // chokepoint, so web creates, task assigns, spawns and triggers all inherit
  // it. Only launchable options qualify (cliAlias); resumes are unaffected —
  // the daemon re-derives a resumed session's model from its transcript.
  let model = profiled ? profiled.model : opts.model;
  // A relaunch hands back the row's stamp: still the default if that is where it came from.
  let modelIsDefault = !profiled && !!conv && modelIsFromDefault(conv, model);
  if (!model && !profiled) {
    const userRow = await ctx.db.get(userId);
    const preferred = userRow?.default_models?.[opts.agentType];
    if (preferred && findModelOption(opts.agentType, preferred)?.cliAlias) {
      model = preferred;
      modelIsDefault = true;
      // Stamp the badge like dispatch does for explicit picks, but never
      // clobber a model the conversation already knows (an explicit pick's
      // stamp, or a prior session's rollup).
      if (conv && !conv.model) {
        const stamp = opts.agentType === "claude" ? `claude-${preferred}` : preferred;
        await ctx.db.patch(opts.conversationId, { model: stamp, model_from_default: stamp });
      }
    }
  }

  const args: Record<string, any> = {
    agent_type: opts.agentType,
    conversation_id: opts.conversationId,
    ...profiled?.args,
  };
  if (projectPath) args.project_path = projectPath;
  if (opts.sessionId) args.session_id = opts.sessionId;
  if (opts.isolated) args.isolated = true;
  if (opts.worktreeName) args.worktree_name = opts.worktreeName;
  if (opts.startFrom) args.start_from = opts.startFrom;
  if (opts.homeOk) args.home_ok = true;
  if (opts.prompt) args.prompt = opts.prompt;
  if (model) args.model = model;
  // The daemon alone knows its Codex provider, and a default may name a model
  // that provider lacks (cli codexDefaultModel.ts). Older daemons ignore this.
  if (model && modelIsDefault) args.model_default = true;
  if (opts.effort) args.effort = opts.effort;
  // A Claude launch that names no account is pinned to the profile covering
  // that machine's current login when it has a live setup-token. Stamped on
  // the row too, so the pin survives every resume. Resolved here, the single
  // start chokepoint.
  const pinnedAccount = !profiled && fixedPin && conv?.cc_account ? conv.cc_account : undefined;
  let ccAccount = profiled ? undefined : (pinnedAccount ?? opts.ccAccount);
  const targetDevice = !profiled && opts.agentType === "claude" && target ? await ownDevice(ctx, userId, target) : null;
  // The pool moved on since this account was named: the start runs on what the
  // machine is on now, and the row names no account the session is not on. A
  // trigger's pin says who pays, so its run keeps the account and waits for it.
  if (!pinnedAccount && ccAccount && accountOffStore(targetDevice?.cc_accounts, ccAccount, Date.now())) {
    ccAccount = undefined;
    if (conv?.cc_account) await ctx.db.patch(opts.conversationId, { cc_account: undefined, cc_account_auto: undefined, ...limitLeft(conv) });
  }
  if (!ccAccount && targetDevice) {
    ccAccount = activeTokenProfile(targetDevice?.cc_accounts, Date.now());
    if (ccAccount && conv && (conv.cc_account !== ccAccount || conv.cc_account_auto !== true)) {
      await ctx.db.patch(opts.conversationId, repin(conv, ccAccount));
    }
  }
  if (ccAccount) args.cc_account = ccAccount;
  if (pinnedAccount) Object.assign(args, { cc_account_required: true, cc_pin_fixed: true }); // fixed: the daemon words a refusal without the account's name
  else if (fixedPin && profiled) args.cc_pin_fixed = true; // and without the profile's
  else if (ccAccount && (opts.ccAccountAuto || ccAccount !== opts.ccAccount)) args.cc_account_auto = true;
  else if (ccAccount && opts.ccAccountRequired && opts.agentType === "claude") args.cc_account_required = true;
  if (opts.stableMode) args.stable_mode = opts.stableMode;
  if (opts.stableExclude?.length) args.stable_exclude = opts.stableExclude;
  if (opts.definition) args.definition = opts.definition;
  // The flag as the row has it now, only when it is on, so an ordinary start's args stay as they were. A daemon uses it only when it cannot ask the server itself (cli noMemoryLaunch.ts); older daemons ignore it.
  if (conv?.no_memory === true) args.no_memory = true;

  return await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "start_session" as const,
    args: JSON.stringify(args),
    created_at: opts.createdAt ?? Date.now(),
    target_device_id: target ?? undefined,
  });
}

export { ownDevice };

/** The trigger pin a run's conversation holds for its whole life (cc_pin_fixed), or null. */
export function fixedPinOf(conv: Pick<Doc<"conversations">, "cc_pin_fixed" | "claude_profile" | "cc_account"> | null | undefined): string | null {
  if (conv?.cc_pin_fixed !== true) return null;
  return conv.claude_profile ? `profile ${conv.claude_profile}` : conv.cc_account ? `account ${conv.cc_account}` : null;
}

/** Whether a reader must not see the account and profile of a run that carries a trigger pin, held, or moved off by a person
 *  or never a Claude one (cc_pin_fixed true or false): which account pays for a trigger's runs is its owner's business, and a co-owner of the
 *  session is not that person. */
export function pinKeptFrom(conv: Pick<Doc<"conversations">, "user_id" | "cc_pin_fixed">, viewerId: Id<"users"> | null | undefined): boolean {
  return typeof conv.cc_pin_fixed === "boolean" && String(viewerId ?? "") !== String(conv.user_id);
}

/** Why a run held to its trigger's pin cannot start as `agentType`, or null. Only Claude can take the pin. */
export function fixedPinRefusal(conv: Parameters<typeof fixedPinOf>[0], agentType: string): string | null {
  const pin = fixedPinOf(conv);
  return pin && agentType !== "claude" ? `This run is pinned to the account or profile its trigger names, which only Claude can use. Keep it on claude, or change the trigger's pin` : null;
}

/** Each queued row's place (1 = next), by conversation id. */
export function placesOf(rows: Doc<"conversations">[]): Map<string, number> {
  const out = new Map<string, number>();
  rows.filter((r) => !leftForGood(r)).forEach((r, i) => out.set(String(r._id), i + 1));
  return out;
}

/** Every queued session's place in its runner's queue (1 = next), by conversation id. */
export async function startQueuePlaces(ctx: Ctx, userId: Id<"users">): Promise<Map<string, number>> {
  return placesOf(await queuedRows(ctx, userId));
}
