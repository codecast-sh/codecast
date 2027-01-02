import { formatScheduledTask, isClosedSession, noRoomText, type CloudPlacementProgress } from "@codecast/shared/contracts";
/**
 * Parking a session on the cloud host: the leaf every creator goes through.
 *
 * A cloud session starts nowhere yet — the browser cannot SSH, so an online
 * LOCAL daemon prepares the host (wake, refresh the checkout, acquire a
 * worktree) and then places the row (cloud.placeConversation). Until then the
 * row is `cloud_placement: "pending"`, owned by the host, and no daemon may
 * deliver into it. This module owns: which laptop prepares, or that the host
 * starts it alone (cloudStartRoute), the command that asks it (enqueueCloudSpawn), the park itself with its idempotency and its per-park token
 * (parkOnCloudHost), the ONE rule deciding whether a launch aimed at the host
 * needs preparing at all (cloudPlacementNeeded, on the shared
 * cloudPlacementFor predicate), and the catch-up a laptop runs when it comes
 * back online (reissueStrandedCloudSpawns).
 *
 * Imports only deviceRouting, sessionRelease, the policy guard, the hold rule and the shared contracts, so
 * devices.ts / conversations.ts / dispatch.ts can all import it.
 */
import { recordsHold, refuseNewWorkOn, requirePlaceable } from "./lib/recordsMachine";
import { v } from "convex/values";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { Id } from "./_generated/dataModel";
import { DEVICE_ONLINE_MS, isOffReservation, pathUnderRoot } from "./deviceRouting";
import { distinctShortRef } from "./conversationSessionLookup";
import { releasePreviousOwner } from "./sessionRelease";
import { policyWorkspaceOf, requireTeamPolicyAllows } from "./lib/teamPolicyGuard";
import { assertNotRegisterOnly } from "./lib/registerOnly";
import { leaveRefusal } from "./lib/machineChange";
import {
  CLOUD_START_RUN_MS,
  STALE_MACHINE_MS,
  cloudHostManaged,
  checkoutInUseMessage,
  cloudPlacementFor,
  deviceDisplayName,
  listedDeviceNames,
  deviceLacksPath,
  deviceServesPath,
  deviceWakesOnUse,
  normalizeCloudStartFrom,
  normalizeCloudWorkspace,
  posixRepoBasename,
  sharedCheckoutOccupant,
  type CheckoutMatch,
  type CheckoutOccupantRow,
  type CloudStartFrom,
  type CloudWorkspaceMode,
} from "@codecast/shared/contracts";

/** The daemon poll's command TTL (users.daemonHeartbeat expires older ones). */
export const COMMAND_TTL_MS = DAEMON_COMMAND_TTL_MS;
/**
 * How long one `cast cloud start` may run (the daemon's child timeout: a cold
 * EC2 boot, a clone and an install). A claimed cloud_spawn stays LIVE this
 * long from its claim, well past the 5-minute poll TTL that would otherwise
 * let a second child start beside the first.
 */
export const CLOUD_SPAWN_RUN_MS = CLOUD_START_RUN_MS;

type Ctx = { db: any };

/** The wire form of CloudWorkspaceMode (@codecast/shared). Absent = isolated. */
export const cloudWorkspaceValidator = v.union(v.literal("isolated"), v.literal("shared"));

/** The wire form of CloudStartFrom (@codecast/shared). Absent = checkout. */
export const cloudStartFromArg = v.union(v.literal("checkout"), v.literal("origin_main"));

/** conversations.cloud_seed minus `at` (the server stamps the time). */
export const cloudSeedArg = v.object({
  source: cloudStartFromArg,
  base: v.string(),
  branch: v.optional(v.string()),
  dirty: v.optional(v.boolean()),
  laptop_root: v.optional(v.string()),
  device_id: v.optional(v.string()),
  reason: v.optional(v.string()),
  /** The laptop tree the session started from: what a later pull merges from. */
  tree: v.optional(v.string()),
});

/**
 * The start_from a park records and forwards: the caller's choice, else the
 * row's stamp, else checkout. A SHARED row never seeds from a laptop tree —
 * the host's main checkout is moved to origin/main — so shared forces
 * origin_main whatever was asked.
 */
export function effectiveStartFrom(workspace: CloudWorkspaceMode | undefined, requested: unknown, rowValue: unknown): CloudStartFrom {
  if (workspace === "shared") return "origin_main";
  return normalizeCloudStartFrom(requested ?? rowValue);
}

/**
 * The alive row holding a checkout on `deviceId`, judged by the shared
 * occupancy rule over every row the device owns. The claim, the placement
 * re-check, both move refusals and the create-time basename check all read
 * through here, so "in use" means one thing.
 */
export async function findSharedCheckoutOccupant(
  ctx: Ctx,
  userId: Id<"users">,
  deviceId: string,
  match: CheckoutMatch,
): Promise<CheckoutOccupantRow | null> {
  // A merging start meets only shared rows (sharedCheckoutOccupant), so it
  // reads only those: every start on a busy host otherwise read every station
  // the host runs, and lost write races to their transcript syncs.
  const owned = match.merging
    ? await ctx.db
      .query("conversations")
      .withIndex("by_owner_device_workspace", (q: any) => q.eq("user_id", userId).eq("owner_device_id", deviceId).eq("cloud_workspace", "shared"))
      .collect()
    : await ctx.db
      .query("conversations")
      .withIndex("by_owner_device", (q: any) => q.eq("user_id", userId).eq("owner_device_id", deviceId))
      .collect();
  const rows: CheckoutOccupantRow[] = owned.map((c: any) => ({
    conversation_id: c._id.toString(),
    short_id: c.short_id ?? null,
    title: c.title ?? null,
    status: c.status ?? null,
    inbox_killed_at: c.inbox_killed_at ?? null,
    cloud_workspace: c.cloud_workspace ?? null,
    cloud_placement: c.cloud_placement ?? null,
    cloud_checkout_path: c.cloud_checkout_path ?? null,
    project_path: c.project_path ?? null,
    session_error: c.session_error ?? null,
  }));
  return sharedCheckoutOccupant(rows, match);
}


/**
 * The caller's own wake-on-use device, or a throw. Validated under the OWNER
 * (the account that runs the session): a team agent box is another user's
 * device and a bot cannot own a cloud park. `conv` is the session that goes
 * there, whose own placement asks requirePlaceable; without one the host gets a
 * new session, refused on a machine reserved for its records.
 */
export async function resolveCloudDevice(ctx: Ctx, ownerUserId: Id<"users">, deviceId: string, conv?: { _id: Id<"conversations"> }): Promise<any> {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", ownerUserId).eq("device_id", deviceId))
    .first();
  const owner = await ctx.db.get(ownerUserId);
  if (!device || !deviceWakesOnUse(device) || owner?.is_bot) {
    throw new Error("Not a cloud host you own");
  }
  if (!conv) await refuseNewWorkOn(ctx, ownerUserId, deviceId);
  return device;
}

function parseArgs(c: any): any {
  try { return c.args ? JSON.parse(c.args) : {}; } catch { return {}; }
}

/**
 * Is a cloud_spawn still being worked on? Unclaimed: inside the poll TTL (a
 * daemon may still pick it up). Claimed: a `cast cloud start` child is running
 * for up to CLOUD_SPAWN_RUN_MS from the claim — including after the heartbeat
 * stamped it `expired_ttl` at minute five (the child keeps running; its
 * reportCommandResult overwrites the stamp with a result when it finishes).
 */
export function cloudSpawnLive(c: any, now: number): boolean {
  if (c.command !== "cloud_spawn") return false;
  if (c.claimed_at !== undefined) {
    if (c.result !== undefined) return false;
    if (c.executed_at !== undefined && c.error !== "expired_ttl") return false;
    return now - c.claimed_at < CLOUD_SPAWN_RUN_MS;
  }
  return c.executed_at === undefined && now - (c.created_at ?? c._creationTime ?? 0) < COMMAND_TTL_MS;
}

/**
 * The LIVE cloud_spawn for a row (cloudSpawnLive). Two reads: the user's
 * pending commands (small) and the ones executed inside the run window, which
 * is where a claimed child past the poll TTL sits. No new index needed.
 */
export async function liveCloudSpawnFor(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">): Promise<any | null> {
  const now = Date.now();
  return (await recentCommands(ctx, userId, now)).find((c: any) =>
    cloudSpawnLive(c, now) && parseArgs(c).conversation_id === conversationId) ?? null;
}

async function recentCommands(ctx: Ctx, userId: Id<"users">, now: number): Promise<any[]> {
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  const recent = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).gte("executed_at", now - CLOUD_SPAWN_RUN_MS))
    .collect();
  return [...pending, ...recent];
}

/** A cloud_spawn is found by its park's token, however long ago it was sent: a laptop can be away all night. */
const spawnRequestId = (token: string): string => `cloud_spawn:${token}`;

/** The last cloud_spawn sent for a park: the laptop it asked, and what it carried. */
async function lastSpawnOf(ctx: Ctx, userId: Id<"users">, token: string | undefined): Promise<{ by?: string; args: any } | null> {
  if (!token) return null;
  const sent = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_request", (q: any) => q.eq("user_id", userId).eq("request_id", spawnRequestId(token)))
    .order("desc")
    .first();
  return sent ? { by: sent.target_device_id, args: parseArgs(sent) } : null;
}

/**
 * Who a start goes to now that the laptop it was sent to has refused it (cloudStartWrongLaptop): the options its next
 * start takes, or null when it stays failed. Only once, and only to an online laptop that is right for it or to the
 * host itself. Waiting for one that is away would hide why this one failed.
 */
export async function refusedStartNext(ctx: Ctx, userId: Id<"users">, conv: any): Promise<ParkOpts | null> {
  const sent = await lastSpawnOf(ctx, userId, conv.cloud_placement_token);
  if (!sent?.by || sent.args.refused_by) return null;
  const { preparer, plain } = await cloudStartRouteFor(ctx, userId, conv.owner_device_id, pathsOf({ gitRoot: conv.git_root, projectPath: conv.project_path }), sent.by);
  if (!plain && !(preparer && isOnline(preparer))) return null;
  return { force: true, refusedBy: sent.by, leaveOut: sent.args.leave_out, machineDefault: conv.cloud_machine_default };
}

/** Retire every live cloud_spawn for a row (an un-park, a re-park). */
export async function supersedeCloudSpawns(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">): Promise<number> {
  const now = Date.now();
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  let n = 0;
  for (const c of pending) {
    if (c.command !== "cloud_spawn" || parseArgs(c).conversation_id !== conversationId) continue;
    await ctx.db.patch(c._id, { executed_at: now, error: "superseded" });
    n++;
  }
  return n;
}

/** The placement fields an un-park clears: the row stops waiting on the host. */
export const CLOUD_UNPARK_PATCH = {
  cloud_placement: undefined,
  cloud_placement_token: undefined,
  cloud_placement_failed_at: undefined,
} as const;

/**
 * A parked row moving onto a machine that is not a wake-on-use host stops
 * waiting for the host: its live cloud_spawn is retired and the returned
 * fields (spread into the move's own patch) clear the park. Without this the
 * row keeps `cloud_placement: "pending"` under its new owner, and no daemon
 * ever delivers its messages (canDaemonSeePendingMessage). Every device move
 * goes through here; a move onto the host itself leaves the park alone.
 */
export async function unparkForMove(ctx: Ctx, conv: any, target: any): Promise<Partial<typeof CLOUD_UNPARK_PATCH>> {
  if (conv.cloud_placement !== "pending" || !target || deviceWakesOnUse(target)) return {};
  await supersedeCloudSpawns(ctx, conv.user_id, conv._id);
  return { ...CLOUD_UNPARK_PATCH };
}

/** The laptops that may prepare a cloud host: they send it their checkout, which a held one may not. */
const preparers = (devices: any[]): any[] => devices.filter((d) => !d.is_remote && !sendsNoStart(d));

/** Why this laptop prepares no cloud host now: switched off, or kept for its records, where preparing one is new work. */
const sendsNoStart = (d: any): string | null => leaveRefusal(d) ?? recordsHold(d);

const byRecency = (a: any, b: any) => b.last_seen - a.last_seen;

const isOnline = (d: any): boolean => Date.now() - d.last_seen < DEVICE_ONLINE_MS;

const pathsOf = (opts: { gitRoot?: string | null; projectPath?: string | null }): string[] => [opts.gitRoot, opts.projectPath].filter((p): p is string => !!p);

const reportersOf = (h: any): string[] => [...(h?.cloud_host_reporters ?? []), ...(h?.cloud_host ? [h.cloud_host.managed_by] : [])];

/**
 * Is the host in this laptop's registry? `cast cloud start` refuses without it. Yes when the laptop has reported on
 * the host, no when it has never reported on any host. Null when we cannot tell: nobody reports on this one, or the
 * laptop has a registry we have only seen other hosts from.
 */
function managesHost(laptop: any, host: any, devices: any[]): boolean | null {
  const reporters = reportersOf(host);
  if (reporters.includes(laptop.device_id)) return true;
  return reporters.length > 0 && !devices.some((h) => reportersOf(h).includes(laptop.device_id)) ? false : null;
}

/**
 * Who starts a session of this folder on `host`: the laptop that prepares it, or the host itself (`plain`).
 *
 * Only a laptop with the folder can prepare the host: one whose roots cover it, else one it serves by its home
 * (deviceServesPath), which also stands in once the covering ones have been gone for a day. Of those, one known not to
 * manage the host is left out, and an online one that manages it comes first. When they are all away the start waits
 * for one of them: another online laptop could only refuse it. When no laptop is known to have the folder, one that may
 * have it is asked: the one `nominated` (the heartbeat re-issue names the laptop that just came back), else the most
 * recently seen. `except` is the laptop that just refused this start, and then such a guess is no better than it was.
 *
 * With no such laptop an online host takes the start as it is: its daemon maps a foreign folder onto its own checkout.
 * A sleeping host cannot, so the start goes to the likeliest laptop, whose refusal says why on the session.
 */
export function cloudStartRoute(devices: any[], hostId: string, paths: string[], opts: { nominated?: string; except?: string } = {}): { preparer: any | null; plain: boolean } {
  const all = preparers(devices).sort(byRecency);
  const locals = all.filter((d) => d.device_id !== opts.except);
  const host = devices.find((d) => d.device_id === hostId);
  const covering = locals.filter((d) => (d.local_project_roots ?? []).some((r: string) => paths.some((p) => pathUnderRoot(p, r))));
  const holders = covering.some((d) => Date.now() - d.last_seen < STALE_MACHINE_MS) ? covering : locals.filter((d) => deviceServesPath(d, paths));
  const guesses = opts.except ? [] : locals.filter((d) => !deviceLacksPath(d, paths));
  const able = (holders.length ? holders : guesses).filter((d) => managesHost(d, host, devices) !== false);
  const online = able.filter(isOnline);
  const preparer = (holders.length && online.find((d) => managesHost(d, host, devices)))
    || online.find((d) => d.device_id === opts.nominated)
    || online[0] || able[0] || null;
  const plain = !preparer && all.length > 0 && paths.length > 0 && !!host && isOnline(host);
  return { preparer: preparer ?? (plain || opts.except ? null : holders[0] ?? locals[0] ?? null), plain };
}

/** The laptop asked when cloudStartRoute names none: the most recently seen, never the one that refused this start. */
const lastResort = (devices: any[], refusedBy?: string): any | undefined => preparers(devices).sort(byRecency).find((d) => d.device_id !== refusedBy);

/** cloudStartRoute over the runner's own devices. */
export async function cloudStartRouteFor(ctx: Ctx, userId: Id<"users">, hostId: string, paths: string[], except?: string) {
  return cloudStartRoute(await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect(), hostId, paths, { except });
}

/**
 * The cloud_spawn that asks a laptop to prepare the host (cloudStartRoute
 * picks it).
 *
 * A laptop that is OFFLINE parks the row with a "waiting" session_error rather
 * than failing the create: its next heartbeat (users.daemonHeartbeat's
 * offline→online transition) re-issues the command, so a 5-minute command TTL
 * cannot strand the row. A laptop kept for its records or switched off sends
 * nothing, so it is never picked; `cast cloud start` asks again before it
 * copies. Throws only for an account with no local device that may send —
 * nothing could prepare the host.
 */
export async function enqueueCloudSpawn(
  ctx: Ctx,
  userId: Id<"users">,
  opts: {
    conversationId: Id<"conversations">;
    cloudDeviceId: string;
    projectPath?: string | null;
    gitRoot?: string | null;
    token?: string;
    /** The laptop that just came online (the heartbeat re-issue): cloudStartRoute's `nominated`. */
    preparerDeviceId?: string;
    /** The laptop that refused this start before. It is not asked again; rides the args JSON so that the start is handed on once (cloud.reportPlacementFailure). */
    refusedBy?: string;
    /** Isolated worktree (absent) or the host's main checkout; rides the args JSON to `cast cloud start --workspace`. */
    workspace?: CloudWorkspaceMode;
    /** What the worktree starts from; rides the args JSON to `cast cloud start --from`. */
    startFrom?: CloudStartFrom;
    /** Home-relative paths the laptop adds to cloud_mirror_exclude first; rides the args JSON to `cast cloud start --leave-out`. */
    leaveOut?: string[];
  },
): Promise<{ commandId: Id<"daemon_commands">; preparerOnline: boolean; preparer: any }> {
  const now = Date.now();
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const locals = preparers(devices);
  if (locals.length === 0) {
    const held = sendsNoStart(devices.find((d: any) => !d.is_remote));
    throw new Error(held ? `No laptop can prepare the cloud host: ${held}` : "No laptop can prepare the cloud host — run the codecast daemon on a machine that has the repo");
  }
  const route = cloudStartRoute(devices, opts.cloudDeviceId, pathsOf(opts), { nominated: opts.preparerDeviceId, except: opts.refusedBy });
  const preparer = route.preparer ?? lastResort(devices, opts.refusedBy) ?? locals[0];
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    ...(opts.token ? { request_id: spawnRequestId(opts.token) } : {}),
    command: "cloud_spawn" as const,
    args: JSON.stringify({
      conversation_id: opts.conversationId,
      cloud_device_id: opts.cloudDeviceId,
      ...(opts.token ? { placement_token: opts.token } : {}),
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      ...(opts.startFrom ? { start_from: opts.startFrom } : {}),
      ...(opts.leaveOut?.length ? { leave_out: opts.leaveOut } : {}),
      ...(opts.refusedBy ? { refused_by: opts.refusedBy } : {}),
    }),
    created_at: now,
    target_device_id: preparer.device_id,
  });
  return { commandId, preparerOnline: isOnline(preparer), preparer };
}

/** What a person calls each of their machines, told apart where two would read the same. Null for a machine they do not have. */
export async function machineNamer(ctx: Ctx, userId: Id<"users">): Promise<(deviceId: string | undefined) => string | null> {
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const names = listedDeviceNames<any>(devices.map((d) => ({ ...d, label: d.label ?? "", platform: d.platform ?? "" })));
  return (deviceId) => {
    const n = deviceId ? names.get(deviceId) : undefined;
    return n ? (n.host ? `${n.name} (${n.host})` : n.name) : null;
  };
}

export function waitingForPreparerError(preparer: { label?: string; platform?: string; is_remote?: boolean }): string {
  const name = preparer.label ? deviceDisplayName({ label: preparer.label, platform: preparer.platform ?? "", is_remote: preparer.is_remote }) : "your laptop";
  return `Waiting for ${name} to come online to prepare the cloud host`;
}

export type ParkOpts = {
  projectPath?: string | null;
  gitRoot?: string | null;
  force?: boolean;
  workspace?: CloudWorkspaceMode;
  startFrom?: CloudStartFrom;
  leaveOut?: string[];
  machineDefault?: boolean | "pool";
  /** The laptop that just refused this start (enqueueCloudSpawn). */
  refusedBy?: string;
};

/** What every start on a cloud host asks before it changes the row, prepared by a laptop or plain. */
async function takeForCloudHost(ctx: Ctx, conv: any, cloudDeviceId: string): Promise<void> {
  assertNotRegisterOnly(conv);
  await requirePlaceable(ctx, conv, cloudDeviceId);
  // Every cloud park passes here (web creates, dispatch, moves, re-parks).
  await requireTeamPolicyAllows(ctx, { workspace: policyWorkspaceOf("conversations", conv) }, "cloud_hosts_disabled");
  // Cloud placement never waits in the work queue (workQueue.ts): a queued
  // row parked on a host leaves it, so placement's own start is not taken
  // for a change to the queued one.
  if (conv.start_queue_key !== undefined) await ctx.db.patch(conv._id, { start_queue_key: undefined, start_queue: undefined });
}

/**
 * Give a row to a cloud host that starts it without a laptop, when cloudStartRoute says so: the host owns it, and no
 * park is left on it; the caller then sends the start (lib/startQueue startOnCloudHost). "laptop", with nothing changed,
 * when one should prepare the host (parkOnCloudHost). "busy" when it asked for the host's own checkout and another
 * session holds that: no laptop claims it here (cloud.claimSharedCheckout), so this is where it is refused. The row then
 * stays parked as a failed start, which says who has the checkout and can be tried again.
 */
export async function takePlainlyOnCloudHost(ctx: Ctx, userId: Id<"users">, conv: any, cloudDeviceId: string, opts: ParkOpts): Promise<"taken" | "busy" | "laptop"> {
  const paths = pathsOf({ gitRoot: opts.gitRoot ?? conv.git_root, projectPath: opts.projectPath ?? conv.project_path });
  if (!(await cloudStartRouteFor(ctx, userId, cloudDeviceId, paths, opts.refusedBy)).plain) return "laptop";
  await takeForCloudHost(ctx, conv, cloudDeviceId);
  await supersedeCloudSpawns(ctx, userId, conv._id);
  const priorDeviceId: string | undefined = conv.owner_device_id;
  const occupant = (opts.workspace ?? conv.cloud_workspace) === "shared" ? await hostCheckoutOccupant(ctx, userId, conv, cloudDeviceId, paths[0]) : null;
  await ctx.db.patch(conv._id, occupant ? {
    owner_device_id: cloudDeviceId,
    cloud_workspace: "shared" as const,
    cloud_placement: "pending" as const,
    cloud_placement_token: undefined,
    cloud_placement_failed_at: Date.now(),
    cloud_placement_progress: undefined,
    session_error: checkoutInUseMessage(occupant.cloud_checkout_path ?? occupant.project_path ?? paths[0], occupant),
    updated_at: Date.now(),
  } : {
    ...CLOUD_UNPARK_PATCH,
    owner_device_id: cloudDeviceId,
    ...(opts.workspace ? { cloud_workspace: opts.workspace } : {}),
    ...(opts.startFrom ? { cloud_start_from: opts.startFrom } : {}),
    cloud_context_too_large: undefined,
    cloud_placement_progress: undefined,
    cloud_machine_default: undefined,
    session_error: undefined,
    updated_at: Date.now(),
  });
  await releasePreviousOwner(ctx, { queueUserId: userId, conversationId: conv._id, sessionId: conv.session_id, priorDeviceId, newDeviceId: cloudDeviceId });
  return occupant ? "busy" : "taken";
}

/** Who holds the host's checkout of this folder's repository, which its daemon maps the folder onto: the same answer as a laptop's claim gets. */
async function hostCheckoutOccupant(ctx: Ctx, userId: Id<"users">, conv: any, hostId: string, folder: string): Promise<CheckoutOccupantRow | null> {
  const host = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", hostId)).first();
  const repoBasename = posixRepoBasename(folder);
  const projectPath = (host?.local_project_roots ?? []).find((r: string) => posixRepoBasename(r) === repoBasename);
  return await findSharedCheckoutOccupant(ctx, userId, hostId, { repoBasename, projectPath, excludeId: conv._id.toString() });
}

/**
 * Park a row on the cloud host and ask a laptop to prepare it.
 *
 * Idempotent only against a LIVE cloud_spawn: a row already pending on this
 * host with a live command is a no-op (null) unless `force` says the folder
 * changed; otherwise — the command expired, `cast cloud start` failed, or the
 * folder moved — it re-enqueues with a FRESH token and clears the previous
 * error, which is what makes "re-pick Cloud Linux" a retry. A prior different
 * owner is released so no laptop keeps a copy running.
 *
 * A PATHLESS park (cloud toggled on before any folder) has nothing to
 * prepare: the row parks tokenless with no cloud_spawn — nobody is preparing
 * it, so the heartbeat re-issue leaves it alone and the folder pick that
 * follows (another park, through here) is what asks a laptop. Enqueueing here
 * would only make `cast cloud start` fail with "not on this machine" seconds
 * after the toggle.
 *
 * `machineDefault`: nobody named this host, it was only the default, so the
 * placement may go to another one. A park without it is binding: the session
 * runs on this host or fails saying who has room.
 */
export async function parkOnCloudHost(
  ctx: Ctx,
  userId: Id<"users">,
  conv: any,
  cloudDeviceId: string,
  opts: ParkOpts = {},
): Promise<Id<"daemon_commands"> | null> {
  await takeForCloudHost(ctx, conv, cloudDeviceId);
  const projectPath = opts.projectPath ?? conv.project_path ?? null;
  const gitRoot = opts.gitRoot ?? conv.git_root ?? null;
  // The mode the row was created with rides every re-park (a folder re-pick,
  // a retry) unless the caller changes it; the child reads it from the args.
  const workspace: CloudWorkspaceMode | undefined = opts.workspace ?? (conv.cloud_workspace === "shared" ? "shared" : conv.cloud_workspace === "isolated" ? "isolated" : undefined);
  // Likewise the seed choice: the caller's, else the row's, else checkout;
  // a shared row is always origin_main.
  const startFrom = effectiveStartFrom(workspace, opts.startFrom, conv.cloud_start_from);
  // Read before the patch: the row handed in may be the live document.
  const priorOwner: string | undefined = conv.owner_device_id;
  const releasePrior = async () => {
    if (priorOwner && priorOwner !== cloudDeviceId) {
      await releasePreviousOwner(ctx, {
        queueUserId: userId,
        conversationId: conv._id,
        sessionId: conv.session_id,
        priorDeviceId: priorOwner,
        newDeviceId: cloudDeviceId,
      });
    }
  };
  if (!projectPath && !gitRoot) {
    await supersedeCloudSpawns(ctx, userId, conv._id);
    await ctx.db.patch(conv._id, {
      owner_device_id: cloudDeviceId,
      cloud_placement: "pending" as const,
      cloud_placement_token: undefined,
      cloud_placement_failed_at: undefined,
      cloud_context_too_large: undefined,
      cloud_placement_progress: undefined,
      cloud_machine_default: opts.machineDefault || undefined,
      ...(opts.startFrom ? { cloud_start_from: startFrom } : {}),
      session_error: undefined,
      updated_at: Date.now(),
    });
    await releasePrior();
    return null;
  }
  // A workspace or seed change is a re-park like a folder change: the child
  // in flight read its mode and start_from from the args JSON, so it must
  // be superseded.
  const modeChanged = !!workspace && workspace !== normalizeCloudWorkspace(conv.cloud_workspace);
  const seedChanged = startFrom !== effectiveStartFrom(normalizeCloudWorkspace(conv.cloud_workspace), undefined, conv.cloud_start_from);
  if (!opts.force && !modeChanged && !seedChanged && conv.cloud_placement === "pending" && conv.owner_device_id === cloudDeviceId && conv.cloud_placement_token
    && await liveCloudSpawnFor(ctx, userId, conv._id)) {
    // Picked again by name while it is being prepared: from now on it is binding.
    if (conv.cloud_machine_default && !opts.machineDefault) await ctx.db.patch(conv._id, { cloud_machine_default: undefined });
    return null;
  }
  await supersedeCloudSpawns(ctx, userId, conv._id);
  const token = crypto.randomUUID();
  const { commandId, preparerOnline, preparer } = await enqueueCloudSpawn(ctx, userId, {
    conversationId: conv._id,
    cloudDeviceId,
    projectPath,
    gitRoot,
    token,
    workspace,
    startFrom,
    leaveOut: opts.leaveOut,
    refusedBy: opts.refusedBy,
  });
  await ctx.db.patch(conv._id, {
    owner_device_id: cloudDeviceId,
    cloud_placement: "pending" as const,
    cloud_placement_token: token,
    // A fresh pick is the retry: whatever the last park failed at is history.
    cloud_placement_failed_at: undefined,
    cloud_context_too_large: undefined,
    cloud_placement_progress: undefined,
    cloud_machine_default: opts.machineDefault || undefined,
    ...(workspace ? { cloud_workspace: workspace } : {}),
    cloud_start_from: startFrom,
    // An isolated park never holds the root: drop a claim a failed shared
    // attempt left behind, so `cast hosts ls` does not attribute it by path.
    ...(workspace === "isolated" ? { cloud_checkout_path: undefined } : {}),
    session_error: preparerOnline ? undefined : waitingForPreparerError(preparer),
    updated_at: Date.now(),
  });
  await releasePrior();
  return commandId;
}

/**
 * The start chokepoint's upgrade rule: a launch that names the runner's own
 * cloud host as its target, from a laptop folder, needs the host prepared.
 * Returns the device to park on, or null to leave the launch alone.
 *
 * Only when the CALLER is the runner: a team agent box's runner is the bot,
 * whose provisioned device heartbeats is_remote+linux too, and parking a
 * teammate's box spawn would strand it. Never for a remote device no laptop
 * reports on (not a managed host), a bot runner, a row already
 * pending or already holding a worktree, an account with no local device
 * (nothing could prepare), or a path the host already holds / nobody claims
 * (cloudPlacementFor !== "park": native starts plainly, ambiguous is left to
 * the explicit cloud_device_id the web sends), or a folder no laptop serves
 * (deviceServesPath), which no laptop could prepare.
 */
export async function cloudPlacementNeeded(
  ctx: Ctx,
  opts: {
    callerUserId?: Id<"users"> | null;
    runnerUserId: Id<"users">;
    conv: any;
    targetDeviceId?: string | null;
    paths: Array<string | null | undefined>;
  },
): Promise<any | null> {
  if (!opts.callerUserId || opts.callerUserId !== opts.runnerUserId) return null;
  if (!opts.targetDeviceId || !opts.conv) return null;
  if (opts.conv.cloud_placement || opts.conv.worktree_path) return null;
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", opts.runnerUserId))
    .collect();
  const target = devices.find((d: any) => d.device_id === opts.targetDeviceId);
  // Only a host some laptop manages (it reports on it: cloud_host) can be
  // prepared. Another remote machine — a second user's daemon on the same
  // box, a peer server — gets the plain start it was named for, and its own
  // daemon makes the worktree.
  if (!target || !cloudHostManaged(target)) return null;
  const runner = await ctx.db.get(opts.runnerUserId);
  if (runner?.is_bot) return null;
  const locals = preparers(devices);
  if (locals.length === 0) return null;
  if (cloudPlacementFor({ target, locals, paths: opts.paths }) !== "park") return null;
  // Park only when some laptop has the folder (a root covering it, or the same home) and so can prepare the host.
  // A folder of another remote machine (cast spawn --device from a second cloud host's checkout) is on no laptop:
  // parking sent its cloud_spawn to a laptop without the folder, which failed, and the row sat parked (Dec 15). Left
  // alone, the host's daemon maps a foreign folder onto its own checkout.
  const paths = opts.paths.filter((p): p is string => !!p);
  return locals.some((d: any) => deviceServesPath(d, paths)) ? target : null;
}

/**
 * A laptop came back online (users.daemonHeartbeat's offline→online
 * transition): every row parked on one of the user's own cloud hosts that
 * nobody is preparing (pending, alive, token present, no live cloud_spawn)
 * gets a fresh cloud_spawn — from the laptop cloudStartRoute picks, and only
 * once that one is online — reusing the row's token so an in-flight `cast
 * cloud start` (if any survived) still matches. Rows without a token are not
 * this loop's to re-issue: a pathless park, or an occupancy refusal, waits for
 * an explicit re-pick. Neither is a park whose `cast cloud start` already
 * FAILED (cloud_placement_failed_at): re-issuing that one wakes the EC2 box,
 * clears the error the human is reading and fails the same way, on every
 * laptop that comes online. It waits for a re-pick too. A host that is switched
 * off is left out unless it runs all the same, since nothing here may start it.
 * Once that is lifted, or the host comes online, its parked sessions go on
 * through a laptop that is online (deviceReservation.startParkedSessions, which
 * names the one host with `onlyHostId`), else when the next laptop comes online.
 */
export async function reissueStrandedCloudSpawns(ctx: Ctx, userId: Id<"users">, localDeviceId: string, onlyHostId?: string): Promise<number> {
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  if (preparers(devices).length === 0) return 0;
  let reissued = 0;
  for (const host of devices.filter((d: any) => deviceWakesOnUse(d) && (!isOffReservation(d) || Date.now() - d.last_seen < DEVICE_ONLINE_MS) && (!onlyHostId || d.device_id === onlyHostId))) {
    const rows = await ctx.db
      .query("conversations")
      .withIndex("by_user_cloud_placement", (q: any) => q.eq("user_id", userId).eq("cloud_placement", "pending").eq("owner_device_id", host.device_id))
      .collect();
    for (const conv of rows) {
      if (!conv.cloud_placement_token) continue;
      if (conv.cloud_placement_failed_at) continue;
      if (!conv.project_path && !conv.git_root) continue;
      if (conv.inbox_killed_at || isClosedSession(conv) || conv.status === "completed") continue;
      const live = await liveCloudSpawnFor(ctx, userId, conv._id);
      if (live?.claimed_at !== undefined) continue;
      // What the last command carried goes along again: the files left out of it, and the laptop that refused it.
      const { leave_out: leaveOut, refused_by: refusedBy } = (await lastSpawnOf(ctx, userId, conv.cloud_placement_token))?.args ?? {};
      const preparer = live
        ? devices.find((d: any) => d.device_id === live.target_device_id)
        : cloudStartRoute(devices, host.device_id, pathsOf({ gitRoot: conv.git_root, projectPath: conv.project_path }), { nominated: localDeviceId, except: refusedBy }).preparer ?? lastResort(devices, refusedBy);
      if (!preparer) continue;
      // Another laptop came online, not the one with the folder: the row keeps waiting, and says for whom.
      const waits = !isOnline(preparer) ?waitingForPreparerError(preparer) : undefined;
      if (live || waits) {
        if (conv.session_error !== waits) await ctx.db.patch(conv._id, { session_error: waits, updated_at: Date.now() });
        continue;
      }
      await enqueueCloudSpawn(ctx, userId, {
        conversationId: conv._id,
        cloudDeviceId: host.device_id,
        projectPath: conv.project_path ?? null,
        gitRoot: conv.git_root ?? null,
        token: conv.cloud_placement_token,
        preparerDeviceId: localDeviceId,
        leaveOut,
        refusedBy,
        workspace: conv.cloud_workspace === "shared" ? "shared" : undefined,
        // Only a row stamped with a choice carries one; an older row's
        // re-issue is byte-identical to before (absent = checkout).
        ...(conv.cloud_start_from ? { startFrom: effectiveStartFrom(normalizeCloudWorkspace(conv.cloud_workspace), undefined, conv.cloud_start_from) } : {}),
      });
      if (conv.session_error) await ctx.db.patch(conv._id, { session_error: undefined, updated_at: Date.now() });
      reissued++;
    }
  }
  return reissued;
}

/** The error the session shows. A full host is told with the machines' own names instead of their registry ids, and the ones that have room. */
export async function placementFailureText(ctx: { db: any }, userId: Id<"users">, p: CloudPlacementProgress | undefined, error: string): Promise<string> {
  if (!p?.no_room) return error;
  const named = await machineNamer(ctx, userId);
  const nameOf = (h: { host_id: string; host_device_id?: string }) => named(h.host_device_id) ?? h.host_id;
  return noRoomText(nameOf(p), p.no_room, nameOf);
}

/** A host that started a session straight from origin says what from, and tells the session when its code is old (cli freshStart.ts). */
export function oldCodeNotice(conv: { _id: string }, old: string) {
  return { content: formatScheduledTask({ title: "This session's code is old", body: old.slice(0, 1000) }), origin: "scheduler" as const, client_id: `old-code:${conv._id}:${Date.now()}` };
}

/** What to tell the session that spawned this one, on every failure, and how to go on: it waits on work that will not start by itself. */
export async function spawnerNotice(ctx: any, conv: any, error: string, token: string | undefined) {
  const spawnerId = conv.parent_conversation_id ?? conv.spawned_by_conversation_id;
  const spawner = spawnerId ? await ctx.db.get(spawnerId) : null;
  if (!spawner || String(spawner.user_id) !== String(conv.user_id) || spawner.inbox_killed_at || isClosedSession(spawner) || conv.inbox_killed_at) return null;
  const ref = await distinctShortRef(ctx, conv);
  return { spawner, message: {
    content: formatScheduledTask({
      title: `${ref} did not start`,
      body: `${ref}${conv.title ? ` "${conv.title}"` : ""} did not start: ${error}\n\nIts brief waits on it. Spawn it again with --device naming another machine and end this one with \`cast kill ${ref}\`, or have a person pick a machine on its page.`,
    }),
    origin: "scheduler" as const,
    client_id: `start-failed:${conv._id}:${token ?? ""}`,
  } };
}
