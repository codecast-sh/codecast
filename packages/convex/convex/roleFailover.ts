// A role's standing session fails over on its own when its host stops serving
// it while work waits (ct-93807). The sweep reads every active role's standing
// session, judges its host (quiet past ROLE_FAILOVER_QUIET_MS, a cast version
// below the floor, a pane that refused input after its automatic restart),
// and when wakes or messages are queued for it, moves it
// to the healthiest always-on machine its owner can run it on, through the
// one move every path uses (orgRoles.performMoveRole). Queued messages follow
// the session's owner_device_id, so they deliver on the new host.
//
// The owner (the person at the top of the role's reporting chain) gets one
// line, and the role carries `failover`, which the role page draws with Move
// back. With no host to move to, or a host its sessions may not leave
// (leaveRefusal), the owner gets the line once and nothing moves. A role set to
// stay on its machine (`stays_put`) is never moved: the same line says what is
// wrong with the machine and offers Move now where the machine lets it go.
//
// A machine that is up and only slow ("freezing") keeps its sessions: it still
// delivers, only later, and its own freeze notice (daemonLogs.ts) tells the
// owner, also of a role that stays put. It is still never picked as a
// destination.
import { personNameFor } from "./lib/personNaming";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, mutation } from "./functions";
import type { Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { isBelowMinimum } from "@platform/flags";
import { cloudHostBootable, deviceWakesOnUse, isOffReservation, isReservedDevice, machineHoldRow } from "@codecast/shared/contracts";
import { chainHeadOf } from "@codecast/shared/contracts/orgAssignee";
import { ROLE_FAILOVER_QUIET_MS, moveBackRefusal, roleFailoverLine, roleFailoverReasonOf, roleHostQuiet, roleMoveBackState, type RoleFailover, type RoleFailoverReason } from "@codecast/shared/contracts/roleFailover";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { LOOP_FREEZE_ALERT_MS } from "./daemonLogs";
import { getSystemConfig } from "./systemConfig";
import { claudeProfileMoveRefusal, listTeamMachines, resolveSessionLaunchDevice } from "./sessionLaunch";
import { holdRowOf, leaveRefusal } from "./lib/machineChange";
import { hasSessionFolder } from "./lib/readerMachine";
import { templateMoveRefusals } from "./lib/templateHost";
import { checkConversationAccess } from "./privacy";
import { findPullableConversation } from "./devices";
import { allRolesInBoundary, requireRole, userCanAdminRole } from "./lib/orgAccess";
import { moveStandingSession, performMoveRole, setRoleSwitch, standingConversationOf, type RoleSwitchArgs } from "./orgRoles";
import { explainLastMove } from "./lib/seatPlace";
import { selfUpdateBlocked } from "./lib/deviceUpdate";
import { emitNotification } from "./notificationRouter";

export { ROLE_FAILOVER_QUIET_MS };

/** After a move, by the sweep or by a person, the sweep leaves the role alone
 *  for this long: a new host that is slow to come up must not bounce the
 *  session around the fleet, and a move back is not undone minutes later. It
 *  counts from `failover_moved_at` and the newest of `moves`, which both
 *  outlive the line. */
export const ROLE_FAILOVER_COOLDOWN_MS = 60 * 60 * 1000;

/** The most roles one sweep reads. */
const SWEEP_ROLES_CAP = 1000;

/** A message that has not reached the agent yet. */
const QUEUED_STATUSES = ["pending", "held"] as const;

type Probe = { device_id: string; last_seen: number; is_remote?: boolean; platform?: string; cloud_host?: any; cli_version?: string; loop_freeze_1h_ms?: number; cloud_wake?: { status: string }; reserved_for?: string } & Parameters<typeof selfUpdateBlocked>[0];

const online = (d: { last_seen: number }, now: number) => now - d.last_seen < DEVICE_ONLINE_MS;
const probesOf = (rows: Probe[], now: number) => rows.map((d) => ({ ...d, online: online(d, now) }));

/**
 * What is wrong with the host a standing session sits on, or null when it
 * serves. Quiet past the threshold is "offline", unless it is a cloud host
 * that queued work boots, which one switched off on purpose is not, and whose last wake did not fail. A host that is
 * up but cannot serve: below the version floor, or a pane refusal since the
 * last failover (conversations.pane_refused_at). "freezing", past the alert
 * bar, comes last: that host still serves, so nothing moves for it
 * (judgeRole), and it must not hide a reason that does move the session.
 */
export function hostTrouble(
  device: Probe | null,
  conv: { pane_refused_at?: number },
  opts: { now: number; roster: Probe[]; minCliVersion: string | null; lastFailoverAt: number },
): RoleFailoverReason | null {
  const { now } = opts;
  if (!device) return "offline";
  if (roleHostQuiet(device.last_seen, now)) {
    const probes = probesOf(opts.roster.some((d) => d.device_id === device.device_id) ? opts.roster : [...opts.roster, device], now);
    const self = probes.find((d) => d.device_id === device.device_id)!;
    if (cloudHostBootable(self, probes) && !isOffReservation(machineHoldRow(self, probes)) && device.cloud_wake?.status !== "failed") return null;
    return "offline";
  }
  if (device.cli_version && isBelowMinimum(device.cli_version, opts.minCliVersion)) return "below_floor";
  if (conv.pane_refused_at && conv.pane_refused_at > opts.lastFailoverAt) return "pane_refused";
  if ((device.loop_freeze_1h_ms ?? 0) >= LOOP_FREEZE_ALERT_MS) return "freezing";
  return null;
}

/**
 * The healthiest always-on machine among the candidates, or null. Always-on
 * is a remote that wakes on use (deviceWakesOnUse): up now, or a cloud host
 * queued work boots. One that has the session's checkout comes first, so it
 * does not resume without its files. Then up beats asleep, a quieter loop beats a busier one, and
 * the latest heartbeat breaks ties. A machine below the floor or frozen is
 * never picked, nor the host being left.
 */
export function pickFailoverHost<T extends Probe>(candidates: T[], fromDeviceId: string, opts: { now: number; minCliVersion: string | null; hasFolder?: (d: T) => boolean }): T | null {
  const { now } = opts;
  const probes = probesOf(candidates, now);
  const fit = candidates.filter((d, i) =>
    d.device_id !== fromDeviceId
    && !isReservedDevice(d)
    && deviceWakesOnUse(d)
    && (probes[i].online || cloudHostBootable(probes[i], probes))
    && !(d.cli_version && isBelowMinimum(d.cli_version, opts.minCliVersion))
    && (d.loop_freeze_1h_ms ?? 0) < LOOP_FREEZE_ALERT_MS);
  const has = opts.hasFolder ?? (() => true);
  fit.sort((a, b) =>
    Number(has(b)) - Number(has(a))
    || Number(online(b, now)) - Number(online(a, now))
    || (a.loop_freeze_1h_ms ?? 0) - (b.loop_freeze_1h_ms ?? 0)
    || b.last_seen - a.last_seen);
  return fit[0] ?? null;
}

/** The person a role answers to: the top of its reporting chain, else its
 *  personal owner, else whoever seated it. */
async function roleOwnerOf(ctx: any, role: any): Promise<Id<"users">> {
  const head = chainHeadOf(role._id, await allRolesInBoundary(ctx, role));
  return (head ?? role.scope_user_id ?? role.host_user_id) as Id<"users">;
}

async function queuedCount(ctx: any, conversationId: Id<"conversations">): Promise<number> {
  let n = 0;
  for (const status of QUEUED_STATUSES) {
    n += (await ctx.db.query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status))
      .take(100)).length;
  }
  return n;
}

/** The machines `ownerId` may move this session to, by the rules
 *  performReparentSessionToDevice refuses on: their own, a team machine only
 *  for a session they own, and of those only one that can run it (a template
 *  role stays on its checkout's machine, a provider profile needs a machine
 *  that has it). A machine the move would refuse must never be picked: the
 *  refusal rolls back the owner's line with it, so a role pinned to a closed
 *  laptop held its queued work and told nobody (2026-12-24). */
async function candidateHosts(ctx: any, ownerId: Id<"users">, conv: any): Promise<any[]> {
  const own = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", ownerId)).collect();
  const ownsIt = (await checkConversationAccess(ctx, ownerId, conv)) === "owner";
  const team = ownsIt ? (await listTeamMachines(ctx, ownerId)).map((m) => m.device) : [];
  const pinnedOff = await templateMoveRefusals(ctx, conv);
  const open = [...own, ...team].filter((d) => !pinnedOff(d.device_id) && !claudeProfileMoveRefusal(conv, d));
  // One whose hold stands on another of its rows is not a place to go: the move would be refused.
  const holds = await Promise.all(open.map((d) => holdRowOf(ctx, d)));
  return open.filter((_, i) => !leaveRefusal(holds[i]));
}

const hostOf = (d: any) => ({ device_id: d.device_id as string, label: (d.label as string) || d.device_id, user_id: d.user_id as Id<"users"> });

async function tellOwner(ctx: any, role: any, anchor: any, ownerId: Id<"users">, f: RoleFailover): Promise<void> {
  const runner = f.to && f.to.user_id !== String(ownerId) ? await ctx.db.get(f.to.user_id as Id<"users">) : null;
  const line = roleFailoverLine(role.handle, f, String(ownerId), () => (runner ? personNameFor(runner, null) : "a teammate"));
  await emitNotification(ctx, {
    event_type: "role_moved",
    entity_type: "org_role",
    entity_id: role.short_id,
    direct_recipient_id: ownerId,
    actor_user_id: anchor?.bot_user_id ?? undefined,
    actor_name: role.name,
    message: line,
    push_body: line,
  });
}

export type FailoverOutcome = { role_id: Id<"org_roles">; handle: string; reason: RoleFailoverReason; moved: boolean; to?: string };

/** What a machine that stays the role's says on its page even with nothing queued: it cannot take work at all. */
const TOLD_WHILE_IDLE: ReadonlySet<RoleFailoverReason> = new Set(["offline", "below_floor"]);

type Trouble = { conv: any; device: Probe | null; reason: RoleFailoverReason; last: RoleFailover | undefined; idle: boolean };
type Verdict = { clearLine: boolean; trouble: Trouble | null };

/**
 * What one role needs, read only: `clearLine` when its failover line is no
 * longer true, `trouble` when its host cannot serve while work waits.
 */
async function judgeRole(ctx: any, role: any, now: number, minCliVersion: string | null): Promise<Verdict> {
  if (role.status !== "active") return { clearLine: false, trouble: null };
  let last: RoleFailover | undefined = role.failover;
  let clearLine = false;
  const movedAt = Math.max(role.failover_moved_at ?? 0, role.moves?.[0]?.at ?? 0, last?.to ? last.at : 0);
  const conv = await standingConversationOf(ctx, role);
  // A move's line says where the standing session sits. Once the session sits
  // anywhere else (moved by hand, back from a cloud host, by any path) the
  // line is false and its Move back points at the wrong place, so it goes.
  if (last?.to && conv && conv.owner_device_id !== last.to.device_id) {
    clearLine = true;
    last = undefined;
  }
  // The setting was turned off again: what it held back is judged afresh.
  if (last?.kept && !role.stays_put) {
    clearLine = true;
    last = undefined;
  }
  if (!role.stays_put && now - movedAt < ROLE_FAILOVER_COOLDOWN_MS) return { clearLine, trouble: null };
  if (!conv?.owner_device_id || conv.register_only || conv.status !== "active") return { clearLine, trouble: null };
  const roster: Probe[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", conv.user_id)).collect();
  const device = roster.find((d) => d.device_id === conv.owner_device_id) ?? null;
  const reason = hostTrouble(device, conv, { now, roster, minCliVersion, lastFailoverAt: movedAt });
  if (!reason || reason === "freezing") {
    // A stuck line is about the host as it was; once the session's host
    // serves again, slowly or not, the role is no longer stuck. A move (with `to`) stays, for
    // its move-back.
    return { clearLine: clearLine || (!!last && !last.to), trouble: null };
  }
  const idle = (await queuedCount(ctx, conv._id)) === 0;
  if (idle && !(role.stays_put && TOLD_WHILE_IDLE.has(reason))) return { clearLine, trouble: null };
  return { clearLine, trouble: { conv, device, reason, last, idle } };
}

/** Judge one role's standing session and move it off a host in trouble.
 *  Returns what it did, or null when the host serves, nothing waits, or the
 *  role moved recently. A false line is clearFalseLine's to clear. */
async function performRoleFailover(ctx: any, role: any, now: number, minCliVersion: string | null): Promise<FailoverOutcome | null> {
  const { trouble } = await judgeRole(ctx, role, now, minCliVersion);
  if (!trouble) return null;
  const { conv, device, reason, last, idle } = trouble;

  const ownerId = await roleOwnerOf(ctx, role);
  const mayMove = (await userCanAdminRole(ctx, ownerId, role)) && !!(await findPullableConversation(ctx, ownerId, String(conv._id)));
  // A host kept for its records, or switched off on purpose, keeps its sessions: the role stays and the line says why.
  const stays = leaveRefusal(await holdRowOf(ctx, device)) ?? undefined;
  const host = mayMove && !stays ? pickFailoverHost(await candidateHosts(ctx, ownerId, conv), conv.owner_device_id, { now, minCliVersion, hasFolder: (d) => hasSessionFolder(d, conv) }) : null;
  const from = device ? hostOf(device) : { device_id: conv.owner_device_id, label: conv.owner_device_id, user_id: conv.user_id };
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;

  const update_blocked = (reason === "below_floor" && device && selfUpdateBlocked(device)?.toLowerCase()) || undefined;
  if (role.stays_put) return keepInPlace(ctx, role, { now, reason, update_blocked, ownerId, from, last, idle, anchor, stays, next: host ? hostOf(host) : undefined });

  const stuck = !host;
  // Said once per stuck host and hold; a host appearing later still moves it.
  if (stuck && last && !last.to && last.from.device_id === from.device_id && last.stays === stays) return null;
  const moved = host ? await performMoveRole(ctx, ownerId, { role_id: String(role._id), device_id: host.device_id, why: `${roleFailoverReasonOf(from.label, reason)} with work waiting` }) : null;
  const to = host ? hostOf(host) : undefined;
  const stored = { at: now, reason, owner_user_id: ownerId, from, ...(to ? { to } : update_blocked ? { update_blocked } : {}), ...(moved?.cross_user ? { cross_user: true } : {}), ...(stays ? { stays } : {}) };
  await ctx.db.patch(role._id, { failover: stored, ...(to ? { failover_moved_at: now } : {}) });
  if (host) await explainLastMove(ctx, role._id, reason, { byPerson: false });
  await tellOwner(ctx, role, anchor, ownerId, asFailover(stored));
  return { role_id: role._id, handle: role.handle, reason, moved: !stuck, ...(to ? { to: to.label } : {}) };
}

/**
 * A role that stays on its machine: the line says what is wrong with the
 * machine and where Move now would take it. The owner is told once work
 * waits, and again only when the machine stops taking work altogether; a
 * change of anything else rewrites the line in silence.
 */
async function keepInPlace(ctx: any, role: any, t: { now: number; reason: RoleFailoverReason; update_blocked?: string; ownerId: Id<"users">; from: ReturnType<typeof hostOf>; last: RoleFailover | undefined; idle: boolean; anchor: any; stays?: string; next?: ReturnType<typeof hostOf> }): Promise<FailoverOutcome | null> {
  const last = t.last && !t.last.to && t.last.from.device_id === t.from.device_id ? t.last : undefined;
  const told = !!last && !last.idle;
  const tell = !t.idle && (!told || (last!.reason !== t.reason && TOLD_WHILE_IDLE.has(t.reason)));
  // A told line stays told when its queue drains: the next wake is the same trouble.
  const idle = t.idle && !told;
  if (!tell && last?.kept && last.reason === t.reason && !!last.idle === idle && last.next?.device_id === t.next?.device_id && last.update_blocked === t.update_blocked && last.stays === t.stays) return null;
  const stored = { at: t.now, reason: t.reason, owner_user_id: t.ownerId, from: t.from, kept: true, ...(t.stays ? { stays: t.stays } : {}), ...(t.update_blocked ? { update_blocked: t.update_blocked } : {}), ...(idle ? { idle } : {}), ...(t.next ? { next: t.next } : {}) };
  await ctx.db.patch(role._id, { failover: stored });
  if (tell) await tellOwner(ctx, role, t.anchor, t.ownerId, asFailover(stored));
  return { role_id: role._id, handle: role.handle, reason: t.reason, moved: false };
}

/** The stored row as the shared words read it (ids as strings). */
const asFailover = (row: any): RoleFailover => ({
  ...row,
  ...(row.next ? { next: { ...row.next, user_id: String(row.next.user_id) } } : {}),
  owner_user_id: String(row.owner_user_id),
  from: { ...row.from, user_id: String(row.from.user_id) },
  ...(row.to ? { to: { ...row.to, user_id: String(row.to.user_id) } } : {}),
});

// The sweep runs in two halves. A query judges every role and names the ones
// that need something; then each of those is judged again and settled in its
// own short mutations: clearing a false line commits apart from the move, so
// a refused move cannot bring the line back. One mutation doing both read every role's session and
// every machine of its owner, which heartbeats and messages write all the
// time, so under load it lost each retry and nothing failed over for 50
// minutes at a stretch (2026-12-21 17:03 to 17:56 UTC).
type PlannedRole = { id: Id<"org_roles">; handle: string; clearLine: boolean; trouble: boolean };

export const planSweep = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, { now }): Promise<{ checked: number; roles: PlannedRole[] }> => {
    const active: any[] = await ctx.db.query("org_roles").filter((q: any) => q.eq(q.field("status"), "active")).take(SWEEP_ROLES_CAP);
    const minCliVersion = await getSystemConfig(ctx, "min_cli_version");
    const roles: PlannedRole[] = [];
    for (const role of active) {
      const { clearLine, trouble } = await judgeRole(ctx, role, now, minCliVersion);
      if (clearLine || trouble) roles.push({ id: role._id, handle: role.handle, clearLine, trouble: !!trouble });
    }
    return { checked: active.length, roles };
  },
});

export const clearFalseLine = internalMutation({
  args: { role_id: v.id("org_roles"), now: v.number() },
  handler: async (ctx, { role_id, now }): Promise<void> => {
    const role = await ctx.db.get(role_id);
    if (role && (await judgeRole(ctx, role, now, await getSystemConfig(ctx, "min_cli_version"))).clearLine) await ctx.db.patch(role_id, { failover: undefined });
  },
});

export const failOverRole = internalMutation({
  args: { role_id: v.id("org_roles"), now: v.number() },
  handler: async (ctx, { role_id, now }): Promise<FailoverOutcome | null> => {
    const role = await ctx.db.get(role_id);
    return role ? performRoleFailover(ctx, role, now, await getSystemConfig(ctx, "min_cli_version")) : null;
  },
});

export const sweep = internalAction({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ checked: number; outcomes: FailoverOutcome[] }> => {
    const now = args.now ?? Date.now();
    const plan: { checked: number; roles: PlannedRole[] } = await ctx.runQuery(internal.roleFailover.planSweep, { now });
    const outcomes: FailoverOutcome[] = [];
    for (const { id, handle, clearLine, trouble } of plan.roles) {
      try {
        if (clearLine) await ctx.runMutation(internal.roleFailover.clearFalseLine, { role_id: id, now });
        if (!trouble) continue;
        const out: FailoverOutcome | null = await ctx.runMutation(internal.roleFailover.failOverRole, { role_id: id, now });
        if (out) outcomes.push(out);
      } catch (e) {
        // One role's refusal or lost retries roll back that role alone; the
        // next pass tries it again.
        console.error(`[roleFailover] @${handle}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { checked: plan.checked, outcomes };
  },
});

/**
 * Move back: the standing session returns to the host the failover took it
 * from, through the same move, always as the caller. A role admin may move it
 * back, and so may the account that ran it there, onto its own machine: that
 * restores its own earlier state and nothing more. A host the caller may
 * not start sessions on is refused with who can (a role admin never places a
 * session on a teammate's unshared machine), and so is a host still past the
 * quiet threshold, which the next sweep would only move it off again.
 */
async function requireSettleableMove(ctx: any, userId: Id<"users">, roleId: string): Promise<{ role: any; f: any }> {
  const role = await requireRole(ctx, userId, roleId, "access");
  const f = role.failover;
  if (!f?.to) throw new Error("This role has no failover to undo");
  const priorRunner = String(f.from.user_id) === String(userId);
  if (!priorRunner && !(await userCanAdminRole(ctx, userId, role))) throw new Error("Only an admin of the role, or whoever ran it there, can move it back");
  return { role, f };
}

export async function performMoveRoleBack(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<any> {
  const { role, f } = await requireSettleableMove(ctx, userId, args.role_id);
  const device = await resolveSessionLaunchDevice(ctx, userId, f.from.device_id);
  const machines = device ? [{ device_id: device.device_id, user_id: String(device.user_id), last_seen: device.last_seen }] : [];
  const state = roleMoveBackState(asFailover(f), machines, Date.now());
  if (state !== "ok") {
    const runner = await ctx.db.get(f.from.user_id);
    throw new Error(moveBackRefusal(asFailover(f), state, () => (runner ? personNameFor(runner, null) : "its owner")));
  }
  return moveStandingSession(ctx, userId, role, f.from.device_id);
}

/** Keep here: the session stays on the host the failover moved it to, and the
 *  move's line leaves the role. Same people as Move back. */
export async function performKeepRoleHere(ctx: any, userId: Id<"users">, args: { role_id: string }): Promise<void> {
  const { role } = await requireSettleableMove(ctx, userId, args.role_id);
  await ctx.db.patch(role._id, { failover: undefined });
}

/**
 * Move now: a person takes a role that stays on its machine to the one its
 * line names. The setting stays on, so it stays there next; the line becomes
 * a move's, with Move back. The machine is checked again, by the sweep's own
 * rules, for the person who presses.
 */
export async function performMoveRoleNow(ctx: any, userId: Id<"users">, args: { role_id: string; device_id: string }): Promise<any> {
  const role = await requireRole(ctx, userId, args.role_id, "admin");
  const f = role.failover;
  if (!f?.kept) throw new Error("This role is not waiting on its machine");
  const conv = await standingConversationOf(ctx, role);
  const now = Date.now();
  const named = conv ? (await candidateHosts(ctx, userId, conv)).filter((d) => d.device_id === args.device_id) : [];
  const host = pickFailoverHost(named, f.from.device_id, { now, minCliVersion: await getSystemConfig(ctx, "min_cli_version") });
  if (!host) throw new Error(`${f.next?.device_id === args.device_id ? f.next.label : "That machine"} can't take it now`);
  const moved = await performMoveRole(ctx, userId, { role_id: String(role._id), device_id: host.device_id, why: `${roleFailoverReasonOf(f.from.label, f.reason)}, moved by hand` });
  await ctx.db.patch(role._id, { failover: { at: now, reason: f.reason, owner_user_id: f.owner_user_id, from: f.from, to: hostOf(host), ...(moved.cross_user ? { cross_user: true } : {}) } });
  await explainLastMove(ctx, role._id, f.reason, { byPerson: true });
  return moved;
}

// Stays on its machine (org schema `stays_put`): on, the sweep never moves the
// role's standing session. Off by default.
export async function performSetStaysPut(ctx: any, userId: Id<"users">, args: RoleSwitchArgs): Promise<any> {
  return setRoleSwitch(ctx, userId, args, "stays_put", "Staying on its machine");
}

export const setStaysPut = mutation({
  // Written out: orgRoles.ts is on an import cycle with this file, so a constant of its is not there yet at load.
  args: { api_token: v.optional(v.string()), role_id: v.string(), on: v.boolean(), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return performSetStaysPut(ctx, userId, { ...args, api_token });
  },
});

export const moveNow = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), device_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return performMoveRoleNow(ctx, userId, args);
  },
});

export const keepHere = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return performKeepRoleHere(ctx, userId, args);
  },
});

export const moveBack = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string() },
  handler: async (ctx, { api_token, ...args }) => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return performMoveRoleBack(ctx, userId, args);
  },
});
