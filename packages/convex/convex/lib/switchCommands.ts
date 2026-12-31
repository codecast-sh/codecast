// The switch/revive execution plan: which device restarts which blocked
// session on which account. Split out of accountSwitch.ts, which re-exports
// insertSwitchCommands for its callers.

import { Id, Doc } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { enqueuePendingMessage, getAuthenticatedActor } from "../pendingMessages";
import { distinctShortRef, findConversationBySessionReference } from "../conversationSessionLookup";
import { blockedContinueClientId } from "../inboxFilters";
import {
  resolveDeviceProfile,
  targetAccountEmail,
  fleetAccount,
  fallbackProfiles,
  tokenBackedProfile,
  continueTargetPin,
  continueNeedsRestart,
  runsPushedLogin,
  runsOwnFleet,
} from "../ccAccountsShared";
import { fleetHostFollowsSwitch } from "../ccSwitchAhead";
import { RESUME_TEXT } from "../pendingMessageWrites";
import { withSafetyBlock, isReservedDevice, isUsageExhausted, exhaustedLabel, peggedWindow, formatCountdown, standingLabel } from "@codecast/shared/contracts";
import { repin, usageMayBlockAnyModel } from "./modelRoom";
import { keepsToBrief, keptStopped, recordsMachines } from "./recordsHold";
import { settleParkedTrigger } from "./parkedRunOwner";
import { poolUsageOverlay } from "../accountPool";
import { runsOnClaudeProfile } from "../sessionLaunch";

export async function hasUndeliveredContinue(ctx: { db: any }, conversationId: Id<"conversations">): Promise<boolean> {
  for (const status of ["pending", "injected"] as const) {
    const rows = await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status))
      .take(50);
    if (rows.some((m: any) => m.content === "continue")) return true;
  }
  return false;
}

/**
 * Where a switch_account command came from, stored in its args as `cause`, which the machine prints on
 * its own command log lines (cli commandLogContext), so two switches there can be told apart. The server decides which kind it is: "app" is a signed-in window,
 * "cast" an API token. The session behind `cast` is the one the CLI names; it is recorded only when it is the caller's
 * own, and an unnamed or unknown one stays plain "cast".
 */
export type SwitchOrigin = "app" | "cast" | `cast in ${string}` | `automatic: ${string}`;

export async function switchOriginOf(ctx: { db: any }, args: { api_token?: string; from_session?: string }): Promise<SwitchOrigin> {
  const actor = await getAuthenticatedActor(ctx, args.api_token);
  if (!actor?.tokenId) return "app";
  const byId = args.from_session ? ctx.db.normalizeId("conversations", args.from_session) : null;
  const session = byId ? await ctx.db.get(byId) : args.from_session ? await findConversationBySessionReference(ctx, args.from_session, actor.userId) : null;
  return session && String(session.user_id) === String(actor.userId) ? `cast in ${await distinctShortRef(ctx, session)}` : "cast";
}

/** The one way a switch_account command is queued: always with its origin. */
export async function insertSwitchCommand(
  ctx: { db: any },
  userId: Id<"users">,
  origin: SwitchOrigin,
  deviceId: string,
  args: Record<string, unknown>,
  now: number,
  requestId?: string,
): Promise<Id<"daemon_commands">> {
  return await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "switch_account" as const,
    args: JSON.stringify({ ...args, cause: origin }),
    created_at: now,
    target_device_id: deviceId,
    ...(requestId ? { request_id: requestId } : {}),
  });
}

// The switch/revive execution plan shared by the manual mutation and the
// auto-switch loop: route each blocked conversation to its online owner device
// (primary as fallback — it can reclaim sessions whose owner died, same rule
// the command executor applies) and insert one switch_account daemon command
// per involved device. A machine kept for its records gets none (recordsHold.ts).
export async function insertSwitchCommands(
  ctx: { db: any },
  userId: Id<"users">,
  opts: {
    // Who or what asked for this (SwitchOrigin).
    origin: SwitchOrigin;
    // Machine-local profile name (device-pinned callers: Settings, auto-switch
    // deciding from the primary's inventory). Resolved to an identity below.
    profile?: string;
    // The account's identity — the cross-device form. Each executing device
    // resolves it against its OWN inventory; names never travel.
    email?: string;
    blocked: Doc<"conversations">[];
    online: Doc<"devices">[];
    primary: Doc<"devices"> | undefined;
    continueBlocked: boolean;
    now: number;
    // A person's switch moves every cloud host that keeps its own fleet and
    // has the account saved, not only the hosts that currently own a parked
    // session. Otherwise the hosts with nothing parked stay on the account
    // the loop last picked and hop again.
    switchFleetHosts?: boolean;
    // The one session the request named by its id (recordsHold.ts).
    only?: Id<"conversations">;
    // Asked for by a person in the app (recordsHold.ts keepsToBrief).
    person?: boolean;
    // conversation id -> the client_id the CALLER already painted its optimistic
    // "continue" bubble with (the web's revive buttons). Handed to the daemon so
    // its post-kill enqueue carries the same id and the server echo replaces that
    // bubble instead of doubling it. Absent for server-initiated revives (the
    // login-flow confirm, the auto-switch loop) — the daemon mints its own.
    continueClientIds?: Record<string, string>;
    // The auto-switch loop's own ids for the plain continues it sends here. A
    // restart does not get one: the daemon's id names the command, which is how
    // the server knows that continue for codecast's own (pendingMessageWrites.ts switchOfResumeSend).
    loopContinueIds?: Record<string, string>;
    // A person moving the runs they named: a trigger's pinned run is moved like any other, and only when it really moves
    // (its machine has the account) is it released from the pin. One that stays where it is keeps it.
    releasePins?: boolean;
  },
): Promise<{
  devices: number;
  routed: number;
  // Of the routed, in a switch: sessions on a Claude provider profile. They restart on that profile, the account does not reach them.
  onProfile: number;
  // Of the routed: killed + resumed by a daemon command vs. sent a plain
  // continue (no-switch revives only; a switch restarts everything).
  restarted: number;
  messaged: number;
  unswitchable: number;
  unswitchableDevices: string[];
  // Hosts on the primary's pushed login that own parked sessions while no
  // primary is online: they cannot switch until it is back, and saving the
  // account on them would not help, so they are not unswitchable.
  waitingOnPrimaryDevices: string[];
  // The machines this plan acted on: sent the switch, or owning a session it
  // continued. A machine it skipped is not among them.
  deviceIds: string[];
  commandIds: Id<"daemon_commands">[];
  sentIds: Id<"conversations">[];
  restartIds: Map<Id<"conversations">, Id<"daemon_commands">>;
}> {
  const onlineById = new Map(opts.online.map((d) => [d.device_id, d]));
  const deviceFor = (deviceId: string): Doc<"devices"> | undefined =>
    onlineById.get(deviceId) ??
    (opts.primary?.device_id === deviceId ? opts.primary : undefined);
  const switchRequested = !!(opts.profile || opts.email);
  const records = await recordsMachines(ctx, userId);
  const blocked = opts.blocked.filter((c) => !keptStopped(records, c, { only: opts.only, move: switchRequested }) && !keepsToBrief(c, opts));
  // Such a machine changes account only for the session it lets through.
  const staysPut = (id: string) => records.has(id) && !blocked.some((c) => c.owner_device_id === id);
  // The identity behind the request: an explicit email, or the email the
  // primary's inventory records for the named profile (absent on old daemons —
  // resolution then degrades to exact-name matching per device). With no
  // primary online, the first online inventory that knows the name says it.
  const target = { profile: opts.profile, email: opts.email };
  const targetEmail = opts.primary
    ? targetAccountEmail(opts.primary.cc_accounts, target)
    : opts.online.map((d) => targetAccountEmail(d.cc_accounts, target)).find(Boolean);

  // The plain "continue" for a session that needs no restart: the same
  // enqueue a hand-typed continue in its composer would make, under the
  // caller's painted client id when it sent one (the server echo then
  // replaces that bubble) or the shared minute-bucketed id otherwise (a
  // racing CLI run and a double-click collapse into one send).
  const restartIds = new Map<Id<"conversations">, Id<"daemon_commands">>();
  const sentIds: Id<"conversations">[] = [];
  let messaged = 0;
  const sendContinue = async (conv: Doc<"conversations">) => {
    // An automatic continue still waiting to land already asks for the retry.
    // Queuing another each paced tick built a backlog (one row a minute while a
    // daemon read the session as busy) that drained as a refused turn every
    // second once it went idle (ct-51376). Auto-switch paints its own client
    // id per minute; that must not bypass this check or the same backlog
    // comes back through the limit path.
    if (await hasUndeliveredContinue(ctx, conv._id)) return;
    const painted = opts.continueClientIds?.[conv._id];
    await enqueuePendingMessage(ctx, conv, userId, {
      content: RESUME_TEXT,
      recovery: true,
      client_id: painted ?? opts.loopContinueIds?.[conv._id] ?? blockedContinueClientId(conv._id, opts.now),
      // A painted id is a person's press in the app: that continue is theirs.
      codecast_resume: !painted || undefined,
    });
    sentIds.push(conv._id);
    messaged++;
    await settleParkedTrigger(ctx, conv, opts.now); // a trigger parked on this run stops waiting for it: recovery continues it
  };

  const groups = new Map<string, Doc<"conversations">[]>();
  // Sessions of offline machines a reserved primary would have reclaimed.
  let heldBack = 0;
  for (const conv of blocked) {
    if (withSafetyBlock(conv).pending_api_error_kind === "safety") continue;
    // A trigger's run holds the account its trigger pinned: no switch moves it (a person switching this one run clears
    // the flag first) and a plain continue goes out on the same account, never through a restart that would re-pin it
    // to the machine's login. The trigger re-arms it when that account's window reopens (parkRunAtLimit).
    if (conv.cc_pin_fixed === true && !(opts.releasePins && switchRequested)) {
      if (!switchRequested && opts.continueBlocked) await sendContinue(conv);
      continue;
    }
    // The primary reclaims a session whose owner is offline only when it is
    // unreserved: a reserved machine runs a switch for its own keychain and
    // never takes over another machine's sessions.
    const owner =
      conv.owner_device_id && onlineById.has(conv.owner_device_id)
        ? conv.owner_device_id
        : opts.primary && !isReservedDevice(opts.primary)
          ? opts.primary.device_id
          : undefined;
    if (!owner && opts.primary) heldBack++;
    if (!owner) {
      // No daemon to execute a restart. A plain continue still has a home —
      // the delivery rail holds it until a daemon comes back — so the
      // no-switch revive queues it rather than dropping the session.
      if (!switchRequested && opts.continueBlocked) await sendContinue(conv);
      continue;
    }
    const list = groups.get(owner) ?? [];
    list.push(conv);
    groups.set(owner, list);
  }
  // Accounts are device-specific: a switch runs on the devices that own the
  // blocked sessions, not on the primary as a matter of course. The primary
  // joins without blocked work of its own in exactly two cases: a pure swap
  // (nothing blocked, the Settings flow; or sessions of offline machines a
  // reserved primary leaves alone, where an unreserved one would have joined
  // by reclaiming them), and a fleet with remote-owned
  // sessions (remotes never swap locally; their credential is the primary's
  // push, so the primary must perform the swap for their revive to matter).
  const hasRemoteGroup = [...groups.keys()].some((id) => runsPushedLogin(deviceFor(id)));
  if (
    switchRequested &&
    opts.primary &&
    !groups.has(opts.primary.device_id) &&
    !staysPut(opts.primary.device_id) &&
    (blocked.length === 0 || heldBack > 0 || hasRemoteGroup)
  ) {
    groups.set(opts.primary.device_id, []);
  }
  if (opts.switchFleetHosts && switchRequested) {
    for (const device of opts.online) {
      if (groups.has(device.device_id) || !runsOwnFleet(device) || staysPut(device.device_id)) continue;
      if (!fleetHostFollowsSwitch(device, { profile: opts.profile, email: targetEmail })) continue;
      groups.set(device.device_id, []);
    }
  }

  // A remote runs whatever account the primary pushes, so its sessions can
  // only continue "on the new account" if the primary itself can swap to it.
  const primaryCanSwitch =
    !switchRequested ||
    !!resolveDeviceProfile(opts.primary?.cc_accounts, {
      profile: opts.profile,
      email: targetEmail,
    }, opts.now);

  const commandIds: Id<"daemon_commands">[] = [];
  let routed = 0;
  let onProfile = 0;
  let restarted = 0;
  let unswitchable = 0;
  const unswitchableDevices: string[] = [];
  const waitingOnPrimaryDevices: string[] = [];
  const deviceIds: string[] = [];
  for (const [deviceId, convs] of groups) {
    const device = deviceFor(deviceId);
    // A host on a fleet store of its own (line-pool copies) switches under
    // its own name for the account, like any local machine.
    const isRemote = runsPushedLogin(device);
    if (switchRequested && isRemote && !opts.primary) {
      waitingOnPrimaryDevices.push(device?.label ?? deviceId.slice(0, 8));
      continue;
    }
    if (switchRequested && isRemote && !primaryCanSwitch) {
      unswitchable += convs.length;
      unswitchableDevices.push(device?.label ?? deviceId.slice(0, 8));
      continue;
    }
    // Each non-remote device swaps under its OWN name for the account. A
    // device that doesn't have the account saved cannot execute the switch —
    // sending a foreign profile name would make its daemon fail before the
    // kill and the continue, silently, after the UI reported success. Skip it
    // and report, so the fix ("save the account on that machine") is visible.
    let localProfile: string | undefined;
    if (switchRequested && !isRemote) {
      localProfile = resolveDeviceProfile(device?.cc_accounts, {
        profile: opts.profile,
        email: targetEmail,
      }, opts.now);
      if (!localProfile) {
        unswitchable += convs.length;
        unswitchableDevices.push(device?.label ?? deviceId.slice(0, 8));
        continue;
      }
    }
    routed += convs.length;
    if (switchRequested) onProfile += convs.filter(runsOnClaudeProfile).length;
    for (const c of convs) if (c.cc_pin_fixed === true && !runsOnClaudeProfile(c)) await ctx.db.patch(c._id, { cc_pin_fixed: false }); // only a switch gets here with one: false = a person moved it (never undefined, which means never pinned)
    deviceIds.push(deviceId);
    // A switch restarts every targeted blocked session because its process is
    // bound to the credential it read at launch. That holds on the fleet store
    // too: a running Claude Code does not pick up a rewritten store, so a
    // continue sent after the swap retries the account the fleet left
    // (2026-11-14: sessions answered with claude2's spent week two and a half
    // hours after the fleet moved off it). A plain continue on the current
    // account restarts only the sessions a message cannot reach
    // (continueNeedsRestart); the rest get the message a hand-typed continue
    // would send.
    const onFleetStore = !isRemote && device?.cc_accounts?.fleet_store === true;
    const restart = switchRequested ? convs : convs.filter((c) => continueNeedsRestart(c, device, opts.now));
    if (!switchRequested && opts.continueBlocked) {
      for (const c of convs) if (!restart.includes(c)) await sendContinue(c);
    }
    // The pin the restarted sessions resume under: the target account's token
    // (the switch target, or the machine's current login for a plain continue)
    // — or no pin when that account has no token, because a session left pinned
    // to the exhausted account would re-source it on resume and undo the revive.
    // The daemon reads the pin from the row at resume, so it is corrected here,
    // before the kill command exists.
    if (!isRemote) {
      const pin = switchRequested && !onFleetStore
        ? tokenBackedProfile(device?.cc_accounts, { profile: localProfile }, opts.now)
        : continueTargetPin(device, opts.now);
      for (const c of restart) {
        if (!c.claude_profile && (c.cc_account ?? undefined) !== pin) await ctx.db.patch(c._id, repin(c, pin));
      }
    }
    if (restart.length === 0 && !(switchRequested && !isRemote)) continue;
    sentIds.push(...restart.map((c) => c._id));
    restarted += restart.length;
    if (opts.continueBlocked) for (const c of restart) await settleParkedTrigger(ctx, c, opts.now);
    commandIds.push(
      await insertSwitchCommand(ctx, userId, opts.origin, deviceId, {
        // Remotes never swap locally — their credential arrives via the
        // primary's push. They only recycle their blocked sessions.
        profile: isRemote ? undefined : localProfile,
        conversation_ids: restart.map((c) => c._id),
        session_ids: Object.fromEntries(restart.map((c) => [c._id, c.session_id])),
        continue_blocked: opts.continueBlocked,
        // What was asked, for the server alone: the machine sends its continues later (recordsHold.ts keepsLateContinue).
        ...(opts.only ? { only: opts.only, move: switchRequested } : {}),
        ...(opts.continueClientIds
          ? {
              client_ids: Object.fromEntries(
                restart
                  .map((c) => [c._id, opts.continueClientIds![c._id]] as const)
                  .filter(([, clientId]) => !!clientId),
              ),
            }
          : {}),
      }, opts.now),
    );
    // The daemon reports `continued` before it enqueues, then does the enqueue
    // after this handler has already returned. When that loop never lands, the
    // sessions stay parked on the account they were switched to. This chain
    // sends the same client id the daemon would, paced the same way.
    const paced = opts.continueBlocked ? restart : [];
    const commandId = commandIds[commandIds.length - 1];
    if (!switchRequested) for (const c of restart) restartIds.set(c._id, commandId);
    // Callers that drive this with a fake db (the recovery tests) pass no
    // scheduler. A present runAfter is the production mutation ctx.
    const runAfter = (ctx as { scheduler?: { runAfter?: (delayMs: number, fn: any, args: any) => Promise<unknown> } }).scheduler?.runAfter;
    if (paced.length > 0 && runAfter && switchRequested) {
      await runAfter(
        0,
        internal.accountSwitch.enqueueSwitchContinue,
        {
          user_id: userId,
          command_id: commandId,
          conversation_ids: paced.map((c) => c._id),
          index: 0,
          ...(opts.continueClientIds ? { client_ids: opts.continueClientIds } : {}),
          ...(opts.only ? { only: opts.only } : {}),
        },
      );
    }
  }
  return { devices: commandIds.length, routed, onProfile, restarted, messaged, unswitchable, unswitchableDevices, waitingOnPrimaryDevices, deviceIds, commandIds, sentIds, restartIds };
}

// The machines that own parked sessions but are offline, by label. With no
// primary online nothing takes those sessions over, so a switch that sent no
// command names them instead of blaming an account that may well be saved.
export async function offlineOwnerLabels(
  ctx: { db: any },
  userId: Id<"users">,
  blocked: Doc<"conversations">[],
  onlineById: Map<string, unknown>,
): Promise<string[]> {
  const owners = new Set(
    blocked.map((c) => c.owner_device_id).filter((id): id is string => !!id && !onlineById.has(id)),
  );
  if (owners.size === 0) return [];
  const devices: Doc<"devices">[] = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  return [...owners].map((id) => devices.find((d) => d.device_id === id)?.label ?? id.slice(0, 8));
}

// A manual switch moves the whole fleet, the cloud hosts that draw the pool
// included, so a switch onto an account with no room parks every session
// again a turn later. On 2026-12-16 agents on several machines each picked a
// target from a view that showed pool accounts as unmeasured, and one host's
// fleet went claude@ (week full) -> nora@ (5-hour window full) -> claude7@
// (week full) in 25 minutes, every hop a fresh round of limit banners. The
// server holds the one meter that counts (poolUsageOverlay: a pool copy reads
// its holder's), so it refuses the hop and names the accounts that have room.
export async function spentTargetRefusal(
  ctx: { db: any },
  userId: Id<"users">,
  online: Doc<"devices">[],
  primary: Doc<"devices"> | undefined,
  target: { profile?: string; email?: string },
  now: number,
  runningModels: () => Promise<string[]>,
): Promise<string | null> {
  const inventories = [primary, ...online.filter((d) => d.device_id !== primary?.device_id)].filter(Boolean) as Doc<"devices">[];
  let email = target.email?.toLowerCase();
  for (const d of inventories) {
    if (email) break;
    email = targetAccountEmail(d.cc_accounts, target)?.toLowerCase();
  }
  if (!email) return null;
  const base = inventories.find((d) => d.cc_accounts?.profiles?.some((p: any) => p.email?.toLowerCase() === email)) ?? primary;
  if (!base) return null;
  const profiles = await poolUsageOverlay(ctx, userId, base.cc_accounts?.profiles ?? []);
  const hit = profiles.find((p) => p.email?.toLowerCase() === email);
  if (!hit) return null;
  if (!usageMayBlockAnyModel(hit.usage, now)) return null;
  const models = await runningModels();
  if (!isUsageExhausted(hit.usage, now, models)) return null;
  const resetsAt = peggedWindow(hit.usage, now)?.resets_at;
  const fleetEmail = fleetAccount(base.cc_accounts, now).email;
  const room = fallbackProfiles(profiles, fleetEmail, now, models)
    .filter((p) => p.email?.toLowerCase() !== email)
    .slice(0, 3)
    .map((p) => `${p.name} (${standingLabel(p.usage, now)})`);
  return (
    `${hit.email} has no room: ${exhaustedLabel(hit.usage, now)}` +
    (resetsAt && resetsAt > now ? `, resets in ${formatCountdown(resetsAt - now)}` : "") +
    `. ${room.length ? `Accounts with room: ${room.join(", ")}.` : "No saved account has room right now."}` +
    " Switch anyway with --force."
  );
}
