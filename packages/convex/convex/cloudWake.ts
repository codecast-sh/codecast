import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import { DEVICE_ONLINE_MS, isOffReservation } from "./deviceRouting";
import { CloudWakeAwsError, findCloudWakeHost, parseCloudWakeAllowlist, startCloudInstance, type CloudWakeHost } from "./cloudWakeAws";
import { castCredentials, castMachineCapacityLeft, castMachineWakeHost } from "./lib/castMachineAws";

/**
 * The ids recovery gives the "continue" it sends: the auto-switch loop's, the one after an account switch, a continue of
 * every stopped session (from the server, and from the web's buttons), and the revive of a session whose process died.
 */
const RECOVERY_ID_RE = /^(?:auto-switch-continue-|acct-switch-|continue-blocked-|acct-revive-|revive-)/;

/**
 * Whether a waiting row is a "continue" recovery sent, never one a person typed (schema pending_messages.recovery). A row
 * from before that mark, or one a machine's own program queued, is known by its id. Its words say nothing: a person
 * types "continue" too.
 */
export const isRecoveryContinue = (row: { recovery?: boolean; human?: boolean; client_id?: string }): boolean =>
  !!row.recovery || (row.human !== true && RECOVERY_ID_RE.test(row.client_id ?? ""));

type WakeCtx = { db: any; scheduler?: { runAfter(delay: number, fn: any, args: any): Promise<unknown> } };
type WakeRequest = { ownerUserId: string; deviceId: string; requestAt: number };
const MAX_ATTEMPTS = 5;
const LEASE_MS = 45_000;
const CHECK_MS = 60_000;
/** Whether the server may have this device woken without a person asking: a remote one that is not switched off. */
const wakesByItself = (d: any): boolean => d?.is_remote === true && !isOffReservation(d);
const refs = () => (internal as any).cloudWake;

export function configuredCloudWakeHosts() {
  try {
    return parseCloudWakeAllowlist(process.env.CAST_CLOUD_WAKE_HOSTS);
  } catch {
    console.warn("cloud_wake_invalid_allowlist");
    return [];
  }
}

export function serverOwnsCloudWake(ownerUserId: string, deviceId: string): boolean {
  return !!findCloudWakeHost(configuredCloudWakeHosts(), ownerUserId, deviceId);
}

/** The host this backend wakes for a device: an allowlisted one
 *  (CAST_CLOUD_WAKE_HOSTS), or a cast machine (castMachines.ts). */
async function serverWakeHost(ctx: WakeCtx, ownerUserId: string, deviceId: string): Promise<{ host: CloudWakeHost; cast: boolean } | undefined> {
  const listed = findCloudWakeHost(configuredCloudWakeHosts(), ownerUserId, deviceId);
  if (listed) return { host: listed, cast: false };
  const cast = await castMachineWakeHost(ctx, ownerUserId, deviceId);
  return cast ? { host: cast, cast: true } : undefined;
}

async function getDevice(ctx: WakeCtx, ownerUserId: string, deviceId: string) {
  return await ctx.db.query("devices").withIndex("by_user_device", (q: any) =>
    q.eq("user_id", ownerUserId).eq("device_id", deviceId)).first();
}

export async function getCloudWakeHostForConversation(ctx: WakeCtx, conversation: any) {
  if (!conversation?.user_id || !conversation?.owner_device_id) return undefined;
  const host = findCloudWakeHost(configuredCloudWakeHosts(), conversation.user_id, conversation.owner_device_id);
  if (!host) return undefined;
  const device = await getDevice(ctx, host.ownerUserId, host.deviceId);
  return device?.is_remote === true ? host : undefined;
}

const requestArgs = { ownerUserId: v.string(), deviceId: v.string(), requestAt: v.number() };
const requestFor = (device: any, requestAt: number): WakeRequest => ({
  ownerUserId: device.user_id, deviceId: device.device_id, requestAt,
});
const answered = (device: any, requestAt: number) =>
  device.last_seen >= requestAt || device.wake_requested_at !== requestAt;

export async function scheduleCloudWake(ctx: WakeCtx, device: any, requestAt: number): Promise<boolean> {
  if (!wakesByItself(device) || !(await serverWakeHost(ctx, device.user_id, device.device_id))) return false;
  if (device.cloud_wake?.request_at === requestAt) return true;
  if (!ctx.scheduler) throw new Error("Cloud wake requires a scheduler");
  const now = Date.now();
  const next = Math.max(now, device.last_seen + DEVICE_ONLINE_MS);
  await ctx.db.patch(device._id, { cloud_wake: {
    request_at: requestAt, attempt: 0, status: "pending", next_attempt_at: next,
  } });
  await ctx.scheduler.runAfter(next - now, refs().wake, requestFor(device, requestAt));
  return true;
}

export async function claimCloudWake(ctx: WakeCtx, args: WakeRequest) {
  const target = await serverWakeHost(ctx, args.ownerUserId, args.deviceId);
  if (!target) return { claimed: false as const, reason: "NotAllowlisted" };
  const device = await getDevice(ctx, args.ownerUserId, args.deviceId);
  if (!device?.is_remote) return { claimed: false as const, reason: "NotRemote" };
  const state = device.cloud_wake;
  if (!state || state.request_at !== args.requestAt) return { claimed: false as const, reason: "StaleRequest" };
  if (answered(device, args.requestAt)) {
    await ctx.db.patch(device._id, { cloud_wake: { ...state, status: "awake", lease_token: undefined, lease_until: undefined } });
    return { claimed: false as const, reason: "Answered" };
  }
  const now = Date.now();
  if (state.status === "failed" || state.status === "awake") return { claimed: false as const, reason: "Terminal" };
  if (state.next_attempt_at > now || (state.lease_until ?? 0) > now) return { claimed: false as const, reason: "NotDue" };
  // Switched off after this wake was planned: the plan is dropped and wake_requested_at stays, so lifting the
  // reservation plans it anew (scheduleCloudWake returns early for a plan that is still on the row).
  if (isOffReservation(device)) {
    await ctx.db.patch(device._id, { cloud_wake: undefined });
    return { claimed: false as const, reason: "Reserved" };
  }
  if (state.attempt >= MAX_ATTEMPTS) {
    await ctx.db.patch(device._id, { cloud_wake: { ...state, status: "failed", last_error: "NoHeartbeat", lease_token: undefined, lease_until: undefined } });
    return { claimed: false as const, reason: "Exhausted" };
  }
  const token = crypto.randomUUID();
  await ctx.db.patch(device._id, { cloud_wake: {
    ...state, status: "starting", attempt: state.attempt + 1, lease_token: token, lease_until: now + LEASE_MS,
  } });
  return { claimed: true as const, host: target.host, cast: target.cast, token };
}

export const claim = internalMutation({ args: requestArgs, handler: claimCloudWake });

type WakeOutcome = WakeRequest & { token: string; error?: string; retryable?: boolean; requestId?: string };
export async function finishCloudWake(ctx: WakeCtx, args: WakeOutcome) {
  const device = await getDevice(ctx, args.ownerUserId, args.deviceId);
  const state = device?.cloud_wake;
  if (!state || state.request_at !== args.requestAt || state.lease_token !== args.token) return false;
  const awake = answered(device, args.requestAt);
  const failed = !!args.error && (!args.retryable || state.attempt >= MAX_ATTEMPTS);
  const next = Date.now() + (args.error ? Math.min(120_000, 30_000 * 2 ** (state.attempt - 1)) : CHECK_MS);
  await ctx.db.patch(device._id, { cloud_wake: {
    ...state, status: awake ? "awake" : failed ? "failed" : args.error ? "pending" : "starting",
    next_attempt_at: next, lease_token: undefined, lease_until: undefined,
    last_error: args.error, aws_request_id: args.requestId ?? state.aws_request_id,
  } });
  if (!awake && !failed) {
    if (!ctx.scheduler) throw new Error("Cloud wake requires a scheduler");
    await ctx.scheduler.runAfter(Math.max(0, next - Date.now()), refs().wake, requestFor(device, args.requestAt));
  }
  return true;
}

export const finish = internalMutation({
  args: { ...requestArgs, token: v.string(), error: v.optional(v.string()), retryable: v.optional(v.boolean()), requestId: v.optional(v.string()) },
  handler: finishCloudWake,
});

export function cloudWakeFailure(error: unknown) {
  const code = error instanceof CloudWakeAwsError ? error.code : "WakeFailed";
  const status = error instanceof CloudWakeAwsError ? error.status : undefined;
  return { error: code, retryable: status === 429 || (status !== undefined && status >= 500) || [
    "NetworkError", "RequestTimeout", "RequestLimitExceeded", "Throttling", "ThrottlingException",
    "IncorrectInstanceState", "InsufficientInstanceCapacity", "InsufficientHostCapacity",
  ].includes(code) };
}

export async function performCloudWake(ctx: any, args: WakeRequest, start = startCloudInstance, capacityLeft = castMachineCapacityLeft): Promise<
  | { claimed: false; reason: string }
  | { claimed: true; error?: string; retryable?: boolean; requestId?: string }
> {
  const claimed = await ctx.runMutation(refs().claim, args);
  if (!claimed.claimed) return claimed;
  let outcome: { error?: string; retryable?: boolean; requestId?: string };
  try {
    // A cast machine wakes on codecast's cast-machine keys, and only while
    // the running cap has room (castMachineAws.ts).
    const credentials = claimed.cast ? castCredentials() : {
      accessKeyId: process.env.CAST_CLOUD_WAKE_AWS_ACCESS_KEY_ID, secretAccessKey: process.env.CAST_CLOUD_WAKE_AWS_SECRET_ACCESS_KEY,
      sessionToken: process.env.CAST_CLOUD_WAKE_AWS_SESSION_TOKEN,
    };
    if (!credentials?.accessKeyId || !credentials.secretAccessKey) throw new CloudWakeAwsError("MissingCredentials");
    if (claimed.cast && !(await capacityLeft())) throw new CloudWakeAwsError("InsufficientInstanceCapacity");
    const result = await start(claimed.host, credentials as { accessKeyId: string; secretAccessKey: string; sessionToken?: string });
    outcome = { requestId: result.requestId };
  } catch (error) {
    outcome = cloudWakeFailure(error);
    console.warn("cloud_wake_failed", { deviceId: args.deviceId, requestAt: args.requestAt, code: outcome.error });
  }
  await ctx.runMutation(refs().finish, { ...args, token: claimed.token, ...outcome });
  return { claimed: true, ...outcome };
}

export const wake = internalAction({ args: requestArgs, handler: (ctx, args) => performCloudWake(ctx, args) });

/** Wake an offline device a message waits for. `lifted` is the scan a reservation change asks for: it also covers a
 *  device a laptop wakes, and plans again a wake that was asked for before and never answered. */
export async function recoverPendingCloudWake(ctx: WakeCtx, args: { ownerUserId: string; deviceId: string; cursor?: string; lifted?: boolean }) {
  if (!args.lifted && !(await serverWakeHost(ctx, args.ownerUserId, args.deviceId))) return false;
  const device = await getDevice(ctx, args.ownerUserId, args.deviceId);
  const now = Date.now();
  if (!wakesByItself(device) || now - device.last_seen < DEVICE_ONLINE_MS) return false;
  if (typeof device.wake_requested_at === "number" && device.wake_requested_at > device.last_seen) {
    return args.lifted ? await requestDeviceWake(ctx, device, "as before") : false;
  }
  const page = await ctx.db.query("conversations").withIndex("by_owner_device", (q: any) =>
    q.eq("user_id", args.ownerUserId).eq("owner_device_id", args.deviceId))
    .paginate({ cursor: args.cursor ?? null, numItems: 50 });
  for (const conversation of page.page) {
    if (!conversation.has_pending_messages || conversation.inbox_killed_at) continue;
    // Parked on the host but not yet prepared: the laptop's work, not the host's.
    if (conversation.cloud_placement === "pending") continue;
    const pending = await ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversation._id).eq("status", "pending")).first();
    if (!pending) continue;
    const requestAt = Math.max(now, device.last_seen + 1, (device.cloud_wake?.request_at ?? 0) + 1);
    await ctx.db.patch(device._id, { wake_requested_at: requestAt, wake_for_recovery: isRecoveryContinue(pending) || undefined });
    await scheduleCloudWake(ctx, device, requestAt);
    return true;
  }
  if (!page.isDone) {
    if (!ctx.scheduler) throw new Error("Cloud wake requires a scheduler");
    await ctx.scheduler.runAfter(0, refs().recoverPending, { ...args, cursor: page.continueCursor });
  }
  return false;
}

export const recoverPending = internalMutation({
  args: { ownerUserId: v.string(), deviceId: v.string(), cursor: v.optional(v.string()), lifted: v.optional(v.boolean()) },
  handler: recoverPendingCloudWake,
});

export async function reconcileCloudWakes(ctx: WakeCtx) {
  const now = Date.now();
  for (const host of configuredCloudWakeHosts()) {
    const device = await getDevice(ctx, host.ownerUserId, host.deviceId);
    if (!wakesByItself(device)) continue;
    const state = device.cloud_wake;
    const requestAt = device.wake_requested_at;
    if (now - device.last_seen >= DEVICE_ONLINE_MS && !(typeof requestAt === "number" && requestAt > device.last_seen)) {
      if (!ctx.scheduler) throw new Error("Cloud wake requires a scheduler");
      await ctx.scheduler.runAfter(0, refs().recoverPending, { ownerUserId: host.ownerUserId, deviceId: host.deviceId });
    }
    if (typeof requestAt === "number" && requestAt > device.last_seen && state?.request_at !== requestAt) {
      await scheduleCloudWake(ctx, device, requestAt);
      continue;
    }
    if (state && answered(device, state.request_at)) {
      if (state.status !== "awake") await ctx.db.patch(device._id, { cloud_wake: { ...state, status: "awake", lease_token: undefined, lease_until: undefined } });
      continue;
    }
    if (typeof requestAt !== "number" || requestAt <= device.last_seen) continue;
    if (!state || state.request_at !== requestAt) {
      await scheduleCloudWake(ctx, device, requestAt);
    } else if (state.status !== "failed" && state.status !== "awake" && state.next_attempt_at <= now && (state.lease_until ?? 0) <= now) {
      if (!ctx.scheduler) throw new Error("Cloud wake requires a scheduler");
      await ctx.scheduler.runAfter(0, refs().wake, requestFor(device, requestAt));
    }
  }
}

export const reconcile = internalMutation({ args: {}, handler: reconcileCloudWakes });
export const status = internalQuery({ args: {}, handler: async (ctx) => {
  const rows = [];
  for (const host of configuredCloudWakeHosts()) {
    const device = await getDevice(ctx, host.ownerUserId, host.deviceId);
    rows.push({ ...host, registered: device?.is_remote === true, last_seen: device?.last_seen,
      wake_requested_at: device?.wake_requested_at, wake: device?.cloud_wake });
  }
  return rows;
} });

/**
 * Work was queued for a conversation. If its owner is a remote device that is
 * offline — a cloud host that powered itself off — retain wake intent until
 * its next heartbeat. Returns whether a wake is pending.
 * Never stamps a local device: nothing can open a closed laptop.
 * `recovery`: the work is a "continue" recovery sent (devices.wake_for_recovery).
 */
export async function requestRemoteWake(ctx: { db: any; scheduler?: { runAfter(delay: number, fn: any, args: any): Promise<unknown> } }, conversation: any, recovery = false): Promise<boolean> {
  const owner = conversation?.owner_device_id as string | undefined;
  if (!owner) return false;
  // A row still waiting for a laptop to prepare the host has nothing for the
  // host to do yet: its pending first message is the laptop's work, and
  // `cast cloud start` wakes the box itself (ensureUp).
  if (conversation?.cloud_placement === "pending") return false;
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", conversation.user_id).eq("device_id", owner))
    .first();
  return await requestDeviceWake(ctx, device, recovery);
}

/** Wake a remote device that has powered itself off, for work only that
 *  machine can do: a trigger's precheck runs on the device bound to it. */
export async function wakeOfflineDevice(ctx: WakeCtx, ownerUserId: string, deviceId: string | undefined): Promise<boolean> {
  const device = deviceId ? await getDevice(ctx, ownerUserId, deviceId) : null;
  if (!device?.is_remote || Date.now() - device.last_seen < DEVICE_ONLINE_MS) return false;
  return await requestDeviceWake(ctx, device);
}

/** Work waits on a remote device: retain wake intent until its next
 *  heartbeat, and have this backend wake it when it can. Returns whether a
 *  wake is pending; a local device never gets one. */
async function requestDeviceWake(ctx: { db: any; scheduler?: { runAfter(delay: number, fn: any, args: any): Promise<unknown> } }, device: any, recovery: boolean | "as before" = false): Promise<boolean> {
  if (!wakesByItself(device)) return false;
  const now = Date.now();
  const pending = typeof device.wake_requested_at === "number" && device.wake_requested_at > device.last_seen;
  const retryFailed = device.cloud_wake?.status === "failed" && !!(await serverWakeHost(ctx, device.user_id, device.device_id));
  const requestAt = pending && !retryFailed ? device.wake_requested_at : Math.max(now, device.last_seen + 1, (device.wake_requested_at ?? device.cloud_wake?.request_at ?? 0) + 1);
  // Recovery alone asked for it only while nothing else has: a wake somebody else asked for first stays theirs.
  const forRecovery = recovery === "as before" || pending ? !!device.wake_for_recovery && recovery !== false : recovery;
  if (requestAt !== device.wake_requested_at || forRecovery !== !!device.wake_for_recovery) {
    await ctx.db.patch(device._id, { wake_requested_at: requestAt, wake_for_recovery: forRecovery || undefined });
  }
  await scheduleCloudWake(ctx, device, requestAt);
  return true;
}

/** Take back a wake only recovery asked for, and nothing has answered yet. */
export async function dropRecoveryWake(ctx: { db: any }, deviceRowId: any): Promise<void> {
  const device = await ctx.db.get(deviceRowId);
  if (!device?.wake_for_recovery || !(device.wake_requested_at > device.last_seen)) return;
  await ctx.db.patch(deviceRowId, { wake_requested_at: undefined, wake_for_recovery: undefined });
}

type WakeableDevice = {
  user_id?: string;
  device_id: string;
  label?: string;
  last_seen: number;
  is_remote?: boolean;
  wake_requested_at?: number;
  reserved_for?: string;
};

/**
 * Remote devices that are asleep with work waiting: a wake stamp newer than
 * their last heartbeat. Pure, so the heartbeat can call it per beat and the
 * rule is unit-testable. A stamp older than the last beat was answered by that
 * beat (the device came up and the stamp is cleared there as well).
 */
export function wakeDevicesFor(
  devices: WakeableDevice[],
  now: number,
): Array<{ device_id: string; label: string | null }> {
  return devices
    .filter(
      (d) =>
        wakesByItself(d) &&
        !serverOwnsCloudWake(d.user_id ?? "", d.device_id) &&
        typeof d.wake_requested_at === "number" &&
        d.wake_requested_at > d.last_seen &&
        now - d.last_seen >= DEVICE_ONLINE_MS,
    )
    .map((d) => ({ device_id: d.device_id, label: d.label ?? null }));
}
