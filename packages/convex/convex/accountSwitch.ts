import { rankForMachine, isRecordsReservation, isClosedSession } from "@codecast/shared/contracts";
// Claude Code account switching + mass-continue for limit-blocked sessions.
//
// The daemon owns the actual swap (the credential lives in the machine's
// keychain) and the teardown ordering (kill blocked processes BEFORE the
// "continue" messages land, or a still-alive process retries on the old
// account's in-memory token). This module owns the SELECTION: which
// conversations are parked on an API-error banner (pending_api_error, stamped
// by messages.ts from the shared classifier in
// @codecast/shared/contracts/apiErrorBanner), which device executes, and the
// "continue" enqueue for the no-swap case (limit window reset).

import { mutation, query, internalMutation } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { Id, Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { getAuthenticatedUserId, enqueuePendingMessage } from "./pendingMessages";
import { findSessionCommandByRequest } from "./daemonCommandUtils";
import { setDeviceAccountNames } from "./lib/deviceAccountNames";
import { classifyApiErrorBanner, CONTINUE_BANNER_KINDS, newestSignificantMessage, isBannerTurn } from "./inboxFilters";
import {
  primaryOnlineDevice,
  actedBlockedConversations,
  skippedBlockedWorkers,
  blockedIncidentNotice,
  ccAccountsArgValidator,
  normalizeCcAccounts,
  decideAutoSwitch,
  fallbackProfiles,
  isWindowRolled,
  recoveryModeOf,
  splitAuthParks,
  AUTO_SWITCH_CONTINUE_KEY,
  AUTO_SWITCH_CODEX_CONTINUE_KEY,
  AUTO_SWITCH_ATTEMPT_EVIDENCE_MS,
  AUTO_SWITCH_PROBE_RETRY_MS,
  resetCreditAttemptKey,
  authRestartAttemptKey,
  AUTO_CONTINUE_WINDOW_MS,
  isAutoContinueEnabled,
  autoRecoveryEnabled,
  withPersonRecovery,
  isBlockedConversation,
  isWorkflowRunLog,
  isCurrentBlock,
  blockedAt,
  BLOCKED_WINDOW_MS,
  isRemoteAuthBlocked,
  isDeviceOnline,
  isValidProfileName,
  targetAccountEmail,
  shouldSweepStaleFlag,
  LOGIN_FLOW_STALE_MS,
  MINT_FLOW_STALE_MS,
  THROTTLE_CONTINUE_SPACING_MS,
  wakeRank,
  pickThrottleContinueBatch,
  pickLimitProbe,
  limitProbeStep,
  throttleContinueAttemptKey,
  activeTokenProfile,
  fleetAccount,
  parkedOnActiveAccount,
  resumePinFor,
  activeCodexProfile,
  freshCodexMeter,
  followsCodexLogin,
  codexAccountNeedsRestart,
  listOnlineDevices,
  findFlowDevice,
  runsOwnFleet,
  BLOCKED_FLAG_CLEAR,
} from "./ccAccountsShared";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import { awaitsManualTarget, decideSwitchAhead, MANUAL_SWITCH_FLIGHT_MS, dropLineHostRefused, holdsManualTarget, hostsLineWork, lineHostsRefuse } from "./ccSwitchAhead";
import { PoolReads, poolUsageOverlay } from "./accountPool";
import { accountChoice, placementOf } from "./lib/accountSpread";
import { recordLimits } from "./lib/limitEvidence";
import { isLiveStation, parentsOf } from "./lib/liveStations";
import { deliverSessionNotificationToParties } from "./lib/sessionNotify";
import { notifySwitchAsk } from "./lib/switchAsk";
import { poolMasks, requestedLogin } from "./lib/poolLogins";
import { canOwnerOrTeamAccess } from "./privacy";
import { recoveryFleet, pauseReleases, releasingLaptop } from "./lib/hostRecovery";
import { AUTO_SWITCH_COOLDOWN_MS, appendAttempts, othersMovedHold, recordManualRecovery, recordOthersMoved, recoveryDecision, type DecisionTarget, type RecoveryDecisionKind } from "./lib/recoveryRecord";
import { jobLagMs } from "./lib/optionalWork";
import { accountStays, keptLabels, keptStopped, noteKept, recordsMachines, type RecoveryAsk } from "./lib/recordsHold";
import { refusesResume } from "./pendingMessageWrites";
import { withoutKeptNote } from "./lib/blockedWorkers";
import { capPass, claimRecoveryPass, isPassPark, readRecoveryPass, recoveryTurns, reserveWake, wakePace, type RecoveryDelivery } from "./lib/recoveryPass";
import { withSafetyBlock, oauthApprovalCode, fleetModels, DAEMON_COMMAND_TTL_MS, isUsageExhausted, exhaustedLabel, peggedWindow, formatCountdown, standingLabel } from "@codecast/shared/contracts";
import { repin, usageMayBlockAnyModel } from "./lib/modelRoom";
import { spendCapsOf } from "./lib/spendCaps";
import { runsOnClaudeProfile } from "./sessionLaunch";
import { hasUndeliveredContinue, insertSwitchCommands, offlineOwnerLabels } from "./lib/switchCommands";
import { pinModelLimitParks, splitModelLimitParks } from "./lib/modelLimitPins";
import { onFreshApiErrorPark, scheduleAutoSwitchCheck } from "./lib/apiErrorPark";

export { insertSwitchCommands };


// A revive targets the CURRENT incident, not history: pending_api_error flags
// linger on sessions that died mid-banner weeks ago (first live run selected 51
// conversations, 50 of them stale). The window is BLOCKED_WINDOW_MS, judged on
// when the block landed (isCurrentBlock). Automatic passes stay at MAX_REVIVE
// so a loop cannot stampede resumes. A person's own continue (the banner, the
// CLI) passes no cap: they asked for the whole incident, and the daemon paces
// the resumes so the provider's per-minute cap still holds.
const MAX_REVIVE = 30;

// A provider profile session runs on its provider's credentials, so its limit or
// sign-in park says nothing about a Claude account and no account switch,
// sign-in or notice about one concerns it. The session shows its own error.
const onClaudeAccount = (c: Doc<"conversations">): boolean => !runsOnClaudeProfile(c);
// A Codex profile session runs on its own profile's login, not the machine's, and
// its limits are not metered per profile yet. Its park says nothing about the
// machine's login, so no reset credit is spent and no continue is tried on its account.
const onCodexLogin = (c: Doc<"conversations">): boolean => !c.codex_profile;
const raisesAccountNotice = (c: Doc<"conversations">): boolean =>
  onClaudeAccount(c) || (c.pending_api_error_kind !== "limit" && c.pending_api_error_kind !== "auth");

// Blocked conversations split by standing: subagents (workers spawned by/for
// another session) are excluded from the default revive — their parent has
// usually moved on, so resuming them spends the fresh account on work nobody
// is waiting for. `includeSubagents` opts them back in; the cap applies to the
// combined acted set, top-level first. `skipped` is the workers the opt-out
// leaves behind — the revive dismisses them (see dismissSkippedWorkers), so
// declining to continue a worker is the same decision as dismissing it.
async function listBlockedConversations(
  ctx: { db: any },
  userId: Id<"users">,
  includeSubagents: boolean,
  includeSafety = false,
  // null: the person named this revive (requestAccountSwitch, continueAllBlocked).
  // The default bounds every automatic caller.
  cap: number | null = MAX_REVIVE,
  ask: RecoveryAsk = {},
): Promise<{
  blocked: Doc<"conversations">[];
  // The same rows before the cap, for a caller that caps per machine.
  uncapped: Doc<"conversations">[];
  skipped: Doc<"conversations">[];
  // Left out of all the others: their machine is kept for its records.
  kept: Doc<"conversations">[];
  keptOn: string[];
  topLevelCount: number;
  subagentCount: number;
  totalBlocked: number;
}> {
  const now = Date.now();
  // Only the flagged rows: a read of every recently updated conversation took
  // the busy sessions along, and their writes failed the commit of every
  // scheduled check that called this. updated_at is never older than the
  // block, so the range is a superset; isCurrentBlock then drops old parks
  // whose row was touched since.
  const recent = await ctx.db
    .query("conversations")
    .withIndex("by_user_pending_api_error", (q: any) =>
      q.eq("user_id", userId).eq("pending_api_error", true).gt("updated_at", now - BLOCKED_WINDOW_MS))
    .order("desc")
    .take(1000);
  const current: Doc<"conversations">[] = recent.map(withSafetyBlock).filter((c: Doc<"conversations">) => isBlockedConversation(c) && isCurrentBlock(c, now));
  // The incident notice (includeSafety) starts nothing, so it still tells the person about these.
  const records = includeSafety ? new Map() : await recordsMachines(ctx, userId);
  const kept = current.filter((c) => keptStopped(records, c, ask));
  const all = kept.length ? current.filter((c) => !kept.includes(c)) : current;
  const topLevel = all.filter((c: Doc<"conversations">) => !runsInParentProcess(c));
  const subagents = all.filter(runsInParentProcess);
  // A pass acts on so many at a time, and a machine wakes them in the order it gets them: those a person waits for lead.
  const acted = [...(includeSafety
    ? includeSubagents ? [...topLevel, ...subagents] : topLevel
    : actedBlockedConversations(all, includeSubagents))].sort((a, b) => wakeRank(a) - wakeRank(b));
  const selected = cap === null ? acted : acted.slice(0, cap);
  return {
    blocked: selected,
    uncapped: acted,
    skipped: skippedBlockedWorkers(all, includeSubagents),
    kept,
    keptOn: keptLabels(records, kept),
    topLevelCount: topLevel.length,
    subagentCount: subagents.length,
    totalBlocked: all.length,
  };
}


// A revive that leaves the workers out dismisses them in the same gesture:
// the user chose not to continue them, and nothing else ever will, so
// carrying them as "blocked" only keeps the incident count (and the header
// pill) inflated with rows nobody will act on. The web banner paints the
// same clear on the click and says so on the button; the CLI prints it.

// An automatic pass makes the same decision the revive button makes: the
// workers it leaves out are dismissed. Without this, the loop revived the
// top-level sessions of an incident and walked away from the workers parked
// beside them — nothing else ever acts on a worker (a continue cannot reach an
// in-process agent), so they sat in the fleet banner as "23 subagent workers
// skipped" until a human clicked the button the loop exists to make
// unnecessary (2026-09-13). Only with a recovery switched on: with both off
// the human runs the incident by hand and keeps the opt-in checkbox.
// Limit-parked workers routed to their parents. A worker runs inside its
// parent's process, so no message reaches it, and a worker that hit a limit
// has already handed the error back to its parent as its result. The parent
// is the session that can redo the work, so it takes the worker's place in
// the recovery: its park stamp and model are the worker's, and the continue
// a switch sends goes to it. Without this, a fleet whose only parks are
// workers (an orchestrator waiting on a workflow) never switched at all.
// Fleet-store machines only. The switch restarts the parent onto the store;
// its workers share its process and the spent account it started on, so the
// restart ends nothing that could still make a request. A Codex worker spent
// its own Codex login's window, which says nothing about its parent's Claude
// account, so it never routes.
// A workflow station is the exception (isLiveStation): it is revived as
// itself on any machine, whatever agent it runs.
async function workerParks(
  ctx: { db: any },
  primary: Doc<"devices"> | undefined,
  skipped: Doc<"conversations">[],
  blocked: Doc<"conversations">[],
): Promise<{ workers: Doc<"conversations">[]; parents: Doc<"conversations">[]; stations: Doc<"conversations">[] }> {
  const fetched = await parentsOf(ctx, skipped);
  const stations = skipped.filter((c) => c.pending_api_error_kind === "limit" && isLiveStation(c, fetched));
  const workers: Doc<"conversations">[] = [];
  const parents = new Map<string, Doc<"conversations"> | null>(blocked.map((c) => [c._id, null]));
  if (!primary?.cc_accounts?.fleet_store || !autoRecoveryEnabled(primary)) return { workers, parents: [], stations };
  for (const worker of skipped) {
    const parentId = worker.parent_conversation_id;
    const parent = parentId ? fetched.get(parentId) ?? null : null;
    // A run's log has no agent to take a station's place.
    if (worker.pending_api_error_kind !== "limit" || worker.agent_type === "codex" || !parentId || (parent && (isWorkflowRunLog(parent) || !onClaudeAccount(parent)))) continue;
    if (!parents.has(parentId)) {
      parents.set(parentId, parent && !runsInParentProcess(parent) && !parent.inbox_dismissed_at
        ? {
            ...parent,
            pending_api_error: true,
            pending_api_error_kind: "limit",
            pending_api_error_at: blockedAt(worker),
            model: worker.model ?? parent.model,
          }
        : null);
    }
    // A parent parked on its own already carries the recovery.
    if (parents.get(parentId)) workers.push(worker);
  }
  return { workers, parents: [...parents.values()].filter((p): p is Doc<"conversations"> => !!p), stations };
}

async function dismissSkippedWorkersAutomatically(
  ctx: { db: any },
  primary: Doc<"devices"> | undefined,
  skipped: Doc<"conversations">[],
): Promise<number> {
  if (!autoRecoveryEnabled(primary)) return 0;
  return dismissSkippedWorkers(ctx, skipped);
}

// The workers a revive that leaves them out dismisses: all but the live stations.
async function dismissibleWorkers(ctx: { db: any }, skipped: Doc<"conversations">[]): Promise<Doc<"conversations">[]> {
  const parents = await parentsOf(ctx, skipped);
  return skipped.filter((c) => !isLiveStation(c, parents));
}

async function dismissSkippedWorkers(ctx: { db: any }, skipped: Doc<"conversations">[]): Promise<number> {
  const leaving = await dismissibleWorkers(ctx, skipped);
  for (const conv of leaving) await ctx.db.patch(conv._id, { ...BLOCKED_FLAG_CLEAR, ...withoutKeptNote(conv) });
  return leaving.length;
}

// Send "continue" to every session parked on a usage-limit or dropped
// connection banner — the post-reset nudge, no account change. The
// processes are typically still alive at the prompt, so plain injection
// retries them; dead ones auto-resume via the delivery rail's repair ladder.
// auth-kind banners are excluded by default: continuing a logged-out session
// just re-fails — that set needs requestAccountSwitch.
export const continueAllBlocked = mutation({
  args: {
    api_token: v.optional(v.string()),
    kinds: v.optional(v.array(v.string())),
    // Subagent workers are skipped unless explicitly included (their parent
    // has usually moved on — reviving them is wasted spend).
    include_subagents: v.optional(v.boolean()),
    // Report what WOULD be continued without enqueueing anything — the CLI
    // shows this and asks before a mass action.
    dry_run: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");

    // limit + connection + fatal by default: all un-park with a plain continue
    // (the limit window rolled / the dead turn retries). auth-blocked sessions
    // need a switch (plain continue re-fails) and error-kind (statusful
    // 429/5xx, self-retrying) never enters the selection at all.
    const kinds = new Set(args.kinds ?? CONTINUE_BANNER_KINDS);
    const { blocked: candidates, skipped, kept, keptOn, topLevelCount, subagentCount, totalBlocked } =
      await listBlockedConversations(ctx, userId, args.include_subagents === true, false, null);
    const blocked = actedBlockedConversations(candidates, args.include_subagents === true)
      .filter((c) => kinds.has(c.pending_api_error_kind ?? "error"));
    if (args.dry_run) {
      return {
        continued: 0,
        would_continue: blocked.length,
        would_dismiss: (await dismissibleWorkers(ctx, skipped)).length,
        top_level: topLevelCount,
        subagents: subagentCount,
        total_blocked: totalBlocked,
        kept: kept.length,
        kept_on: keptOn,
      };
    }
    await noteKept(ctx, kept);
    const dismissedSubagents = await dismissSkippedWorkers(ctx, skipped);

    // The no-switch revive: a plain continue for every session a message can
    // reach, a kill + resume (with its account pin corrected) for the ones it
    // cannot — a session pinned to another account's setup-token would only
    // re-fail on that account.
    const now = Date.now();
    const { online, primary } = await listOnlineDevices(ctx, userId, now);
    const res = await insertSwitchCommands(ctx, userId, {
      profile: undefined,
      blocked,
      online,
      primary,
      continueBlocked: true,
      now,
    });
    if (primary && (res.devices > 0 || res.messaged > 0)) {
      await recordManualRecovery(ctx, primary, blocked, now);
    }
    return {
      continued: res.messaged + res.restarted,
      restarted: res.restarted,
      subagents: subagentCount,
      dismissed_subagents: dismissedSubagents,
      total_blocked: totalBlocked,
      kept: kept.length,
      kept_on: keptOn,
    };
  },
});

// Ask the daemon fleet to switch the active CC account to a saved profile and
// revive every blocked session on the new account. One switch_account command
// per involved device: each carries that device's blocked conversations; the
// daemon swaps (non-remote only — remotes run on a credential PUSHED from the
// primary, never their own), kills those processes, then enqueues the
// continues. With no `profile` this degrades to revive-only (kill + continue).
function codexCommand(device: Doc<"devices">, profile: string, from: string, to: string, now: number) {
  const accounts = device.codex_accounts;
  const target = accounts?.profiles.find(p => p.name === profile);
  if (device.is_remote || !accounts?.can_switch || !from || !to || from === to ||
      accounts.active_email !== from || target?.email !== to || target.reserved_for) {
    throw new Error("The Codex login changed or is unavailable. Choose an available account.");
  }
  return {
    user_id: device.user_id, target_device_id: device.device_id, command: "switch_account" as const,
    created_at: now, args: JSON.stringify({ codex_switch: { profile, from, to }, continue_blocked: false }),
  };
}

export const requestAccountSwitch = mutation({
  args: {
    codex_switch: v.optional(v.object({ profile: v.string(), from: v.string(), to: v.string() })),
    api_token: v.optional(v.string()),
    profile: v.optional(v.string()),
    // The target account's identity. Profile NAMES are machine-local aliases,
    // so a cross-device switch passes the email and each executing device
    // resolves its own name; `profile` remains for device-pinned callers
    // (Settings) and is resolved to an email via the executing device's
    // inventory when possible.
    email: v.optional(v.string()),
    // false = pure swap, touch no sessions (the Settings page's switch). The
    // default (true) is the incident flow: kill + continue the blocked set.
    continue_blocked: v.optional(v.boolean()),
    // Pin the executing device (Settings shows per-device profiles). Defaults
    // to the primary; revives still fan out to blocked sessions' owners.
    device_id: v.optional(v.string()),
    // Subagent workers are skipped unless explicitly included (their parent
    // has usually moved on — reviving them is wasted spend).
    include_subagents: v.optional(v.boolean()),
    // Report the selection without inserting any daemon command — the CLI
    // shows this and asks before a mass revive.
    dry_run: v.optional(v.boolean()),
    // conversation id -> client_id, from a caller that already painted the
    // "continue" locally (the web's revive buttons paint every acted session
    // on the click). Forwarded to the daemon so its enqueue carries the same
    // id and the echo replaces the painted bubble. Without conversation_ids
    // (the banner acting on the whole incident) its keys are also the sessions
    // to restart, and the skipped workers are dismissed.
    continue_client_ids: v.optional(v.record(v.string(), v.string())),
    // Scope the revive to these conversations (a session's own card acting on
    // itself). Only blocked rows among them are acted on; a named subagent
    // worker counts as included; nothing outside the set is touched or
    // dismissed. Absent = the sessions continue_client_ids names, or the whole
    // blocked set when that is absent too (the CLI).
    conversation_ids: v.optional(v.array(v.id("conversations"))),
    // The web store's id for this switch (requestAccountSwitch). It lands on
    // the swapping machine's switch_account row, so the row the click painted
    // settles when that daemon reports; a replayed request queues nothing.
    request_id: v.optional(v.string()),
    // Refuse a target whose meter shows no room, naming accounts that have
    // some. `cast accounts use --continue` sends it (and leaves it off on
    // --force): agents run that command from machines whose own view of the
    // pool can be unmeasured. The app's pickers draw each account's meter
    // beside it, so a person choosing there sees what they pick.
    refuse_spent: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const replay = args.request_id !== undefined && await findSessionCommandByRequest(ctx, userId, args.request_id);
    if (replay) return { devices: 1, conversations: 0, unreachable: 0, command_ids: [replay._id], replayed: true };
    if (args.codex_switch) {
      if (!args.device_id || args.profile || args.email || args.continue_blocked !== false || args.dry_run) {
        throw new Error("Choose one machine and one Codex profile");
      }
      const now = Date.now();
      const { primary, online } = await listOnlineDevices(ctx, userId, now);
      if (!primary || primary.device_id !== args.device_id) throw new Error("Switch Codex on the primary machine");
      const { profile, from, to } = args.codex_switch;
      let resume;
      if (args.conversation_ids) {
        if (args.conversation_ids.length !== 1) throw new Error("Choose one parked Codex session");
        const id = args.conversation_ids[0];
        const { blocked } = await listBlockedConversations(ctx, userId, true, false, null);
        const park = blocked.find(c => c._id === id);
        if (!park) return { devices: 0, conversations: 0, unreachable: 0, command_ids: [] };
        if (park.agent_type !== "codex" || !onCodexLogin(park) || park.pending_api_error_kind !== "limit" ||
            !followsCodexLogin(park.owner_device_id, primary, online)) {
          throw new Error("Choose a Codex session on this machine’s login");
        }
        resume = { id, owner: park.owner_device_id ?? primary.device_id, parked_at: blockedAt(park), client_id: args.continue_client_ids?.[id] };
      }
      const current = primary.cc_auto_switch_state ?? {};
      if (current.codex_pending && now - current.codex_pending.at < DAEMON_COMMAND_TTL_MS) {
        throw new Error("A Codex switch is already in progress");
      }
      const command = await ctx.db.insert("daemon_commands", {
        ...codexCommand(primary, profile, from, to, now), request_id: args.request_id,
      });
      const retry = now + (resume ? 5000 : AUTO_SWITCH_COOLDOWN_MS + 5000);
      await ctx.db.patch(primary._id, { cc_auto_switch_state: {
        ...current, codex_proposal: undefined, codex_decision: undefined,
        codex_pending: { command, at: now, to, resume, keys: ["codex:" + profile] },
        // A card press belongs to that session's command row. A fleet-wide
        // action would tell every other parked session it was resuming too.
        // The shared action and timestamp also anchor a manual Claude hold.
        ...(resume || (current.last_action === "manual" && current.last_decision?.kind === "switch")
          ? {} : { last_action: "codex_switch:" + profile, last_action_at: now }),
      } });
      await ctx.scheduler.runAt(retry, internal.accountSwitch.autoSwitchCheck, { user_id: userId, codex_command: command });
      return { devices: 1, conversations: resume ? 1 : 0, unreachable: 0, command_ids: [command] };
    }
    const { masks, wanted } = await requestedLogin(ctx, userId, args);

    const now = Date.now();
    const reviveWanted = args.continue_blocked !== false;
    const scope = args.conversation_ids ? new Set<string>(args.conversation_ids) : null;
    const includeSubagents = args.include_subagents === true || scope !== null;
    const only = args.conversation_ids?.length === 1 ? args.conversation_ids[0] : undefined;
    const move = !!(wanted.profile || wanted.email);
    const listed = reviveWanted
      ? await listBlockedConversations(ctx, userId, includeSubagents, false, null, { only, move })
      : { blocked: [], skipped: [], kept: [], keptOn: [], topLevelCount: 0, subagentCount: 0, totalBlocked: 0 };
    const { topLevelCount, subagentCount, totalBlocked } = listed;
    // A whole-banner request can also dismiss skipped workers. It still only
    // restarts the sessions the person saw, even if new ones parked in transit.
    const selected = scope ?? (args.continue_client_ids ? new Set(Object.keys(args.continue_client_ids)) : null);
    const candidates = selected ? listed.blocked.filter((c) => selected.has(c._id)) : listed.blocked;
    const kept = selected ? listed.kept.filter((c) => selected.has(c._id)) : listed.kept;
    const records = await recordsMachines(ctx, userId);
    const left = { kept: kept.length, kept_ids: kept.map((c) => c._id), kept_on: keptLabels(records, kept) };
    if (scope && kept.length && kept.length === scope.size) {
      throw new Error(`${left.kept_on.join(", ")} ${left.kept_on.length === 1 ? "is" : "are"} kept for ${left.kept_on.length === 1 ? "its" : "their"} records, so nothing there is ${move ? "moved to another account" : "continued"}. A message to a session still gets through.`);
    }
    // A scoped revive dismisses nothing: the caller named its targets, and the
    // workers it did not name are someone else's decision.
    const skipped = scope ? [] : listed.skipped;
    const blocked = actedBlockedConversations(candidates, includeSubagents);
    // Named sessions that already recovered never become a pure account swap,
    // but the workers a banner press said it would dismiss still are.
    if (selected && !blocked.length && !args.dry_run && reviveWanted) {
      const dismissed = await dismissSkippedWorkers(ctx, skipped);
      return { devices: 0, conversations: 0, unreachable: 0, command_ids: [], dismissed_subagents: dismissed, ...left };
    }
    // Asked before the dry run answers, so the CLI's probe reports a refusal
    // before it asks to confirm a revive that would then be refused.
    if ((wanted.profile || wanted.email) && args.refuse_spent) {
      const { online: seen, primary: seenPrimary } = await listOnlineDevices(ctx, userId, now);
      const target = args.device_id ? seen.find((d: any) => d.device_id === args.device_id) : seenPrimary;
      const refusal = await spentTargetRefusal(ctx, userId, seen, target, { profile: wanted.profile, email: wanted.email }, now);
      if (refusal) throw new Error(masks.text(refusal));
    }
    if (args.dry_run) {
      return {
        devices: 0,
        conversations: blocked.length,
        would_dismiss: (await dismissibleWorkers(ctx, skipped)).length,
        top_level: topLevelCount,
        subagents: subagentCount,
        total_blocked: totalBlocked,
        unreachable: 0,
        command_ids: [],
        dry_run: true,
        ...left,
      };
    }
    const { online, primary: freshestPrimary } = await listOnlineDevices(ctx, userId, now);
    const onlineById = new Map(online.map((d: any) => [d.device_id, d]));
    const primary = args.device_id ? onlineById.get(args.device_id) : freshestPrimary;

    // A pinned device must be online. Without a pin, an offline primary is no
    // reason to refuse: every online owner of a parked session switches its
    // own sessions on its own saved copy of the account, and the switch fails
    // below only when none of them holds it. What needs the primary (reclaiming
    // an offline owner's sessions, swapping for remotes on a pushed login) is
    // left out: nothing queues it, so those sessions stay parked until a switch
    // runs again with their owner or a primary online (or recovery moves them).
    if (!primary && args.device_id && (wanted.profile || wanted.email)) {
      throw new Error("That device's daemon is offline");
    }
    const pinned = args.device_id && move ? records.get(args.device_id) : undefined;
    if (pinned && !blocked.some((c) => c.owner_device_id === pinned.device_id)) {
      throw new Error(accountStays(pinned));
    }
    await noteKept(ctx, kept);

    // A pure swap (continue_blocked: false) selects nothing, so `skipped` is
    // empty there and Settings' account switch never touches a session.
    const dismissedSubagents = await dismissSkippedWorkers(ctx, skipped);
    const res = await insertSwitchCommands(ctx, userId, {
      profile: wanted.profile,
      email: wanted.email,
      blocked,
      online,
      primary,
      continueBlocked: args.continue_blocked !== false,
      now,
      continueClientIds: args.continue_client_ids,
      // Different selections can use different accounts in the same gesture.
      switchFleetHosts: !selected && move,
      only,
    });
    // A switch that no device could execute is a failure, not a quiet no-op:
    // tell the caller which machines lack the account instead of letting the
    // sessions drift back to blocked after an optimistic success toast.
    // The primary does the swap, so its row is the switch's outcome; a revive
    // with no swap binds to the first device that recycles sessions.
    if (args.request_id !== undefined && res.commandIds.length > 0) {
      const rows = await Promise.all(res.commandIds.map((id) => ctx.db.get(id)));
      const bound = rows.find((r: any) => r?.target_device_id === primary?.device_id) ?? rows[0];
      if (bound) await ctx.db.patch(bound._id, { request_id: args.request_id });
    }
    if ((wanted.profile || wanted.email) && res.devices === 0) {
      const keptMain = primary ? undefined : online.find((d) => !d.is_remote && records.has(d.device_id));
      if (keptMain) throw new Error(accountStays(keptMain));
      const offline = primary ? [] : await offlineOwnerLabels(ctx, userId, blocked, onlineById);
      const waiting = res.waitingOnPrimaryDevices;
      const notes = [
        offline.length > 0 &&
          `parked sessions on ${offline.join(", ")} stay parked while ${offline.length === 1 ? "it is" : "they are"} offline`,
        waiting.length > 0 &&
          `${waiting.join(", ")} ${waiting.length === 1 ? "runs" : "run"} on the primary's pushed login, so ${waiting.length === 1 ? "its" : "their"} parked sessions wait for the primary`,
      ].filter(Boolean);
      const offlineNote =
        `${notes.join("; ")}. No primary machine is online to take them over; run the switch again once one is back`;
      if (notes.length > 0 && res.unswitchableDevices.length === 0) {
        throw new Error(`No online machine can run this switch: ${offlineNote}.`);
      }
      throw new Error(
        `No online device has the account ${args.email ?? `"${args.profile}"`} saved` +
          (res.unswitchableDevices.length > 0
            ? ` (missing on ${res.unswitchableDevices.join(", ")})`
            : "") +
          " — log into it there once and save it: cast accounts save <name>" +
          (notes.length > 0 ? `. Also, ${offlineNote}.` : ""),
      );
    }

    if (res.devices > 0 || res.messaged > 0) {
      const email = wanted.email ?? targetAccountEmail(primary?.cc_accounts, { profile: wanted.profile, email: wanted.email });
      const switchTo = (wanted.profile || wanted.email) ? { profile: wanted.profile, email } : undefined;
      const acted = new Set(res.deviceIds);
      // A whole-fleet switch to the account the primary already runs on sends
      // it nothing to do, and still says where the person wants the fleet.
      if (primary && !selected && email && fleetAccount(primary.cc_accounts, now).email === email) acted.add(primary.device_id);
      // Each machine decides from its own row (recoveryFleet), so each one that
      // was acted on holds the target. A machine sent no switch never arrives on
      // that account, and waiting for it to would stop its recovery
      // (awaitsManualTarget), so it records none: one press can send the
      // primary to one account and another machine to a second.
      for (const id of acted) {
        const device = onlineById.get(id);
        if (device) await recordManualRecovery(ctx, device, blocked, now, switchTo);
      }
      if (primary && !acted.has(primary.device_id)) await recordOthersMoved(ctx, primary, blocked, now);
    }

    return {
      devices: res.devices,
      conversations: res.routed,
      // No-switch revives split: sessions a message reaches vs. sessions
      // killed + resumed first (signed out, or pinned to another account).
      restarted: res.restarted,
      messaged: res.messaged,
      subagents: subagentCount,
      dismissed_subagents: dismissedSubagents,
      total_blocked: totalBlocked,
      unreachable: blocked.length - res.routed - res.unswitchable,
      // Sessions owned by machines that don't have the target account saved —
      // no command was sent for them; the account must be saved there first.
      unswitchable: res.unswitchable,
      unswitchable_devices: res.unswitchableDevices,
      // Hosts on the primary's pushed login whose parked sessions wait for it.
      waiting_on_primary_devices: res.waitingOnPrimaryDevices,
      command_ids: res.commandIds,
      ...left,
    };
  },
});

// A manual switch moves the whole fleet, the cloud hosts that draw the pool
// included, so a switch onto an account with no room parks every session
// again a turn later. On 2026-12-16 agents on several machines each picked a
// target from a view that showed pool accounts as unmeasured, and one host's
// fleet went claude@ (week full) -> nora@ (5-hour window full) -> claude7@
// (week full) in 25 minutes, every hop a fresh round of limit banners. The
// server holds the one meter that counts (poolUsageOverlay: a pool copy reads
// its holder's), so it refuses the hop and names the accounts that have room.
async function spentTargetRefusal(
  ctx: { db: any },
  userId: Id<"users">,
  online: Doc<"devices">[],
  primary: Doc<"devices"> | undefined,
  target: { profile?: string; email?: string },
  now: number,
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
  const models = await runningClaudeModels(ctx, userId, now);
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

const SWITCH_CONTINUE_POLL_MS = 3_000;

/** Whether a switch_account result comes from a daemon that admits its own continues by room. */
export function daemonAdmitsContinues(result: string | undefined): boolean {
  if (!result) return false;
  try { return JSON.parse(result)?.admission === "room"; } catch { return false; }
}

export const enqueueSwitchContinue = internalMutation({
  args: {
    user_id: v.id("users"),
    command_id: v.id("daemon_commands"),
    conversation_ids: v.array(v.id("conversations")),
    index: v.number(),
    client_ids: v.optional(v.record(v.string(), v.string())),
  },
  handler: async (ctx, args) => {
    const conversationId = args.conversation_ids[args.index];
    if (!conversationId) return;
    // The daemon kills each session before it continues it. A continue that
    // lands first goes into the turn the kill interrupts and is lost, and the
    // daemon's own continue then dedupes against it (jx7e8bb, 2026-12-16), so
    // the backup waits for the command to run, or to outlive its TTL, after
    // which no daemon will run it.
    const command = await ctx.db.get(args.command_id);
    if (command && !command.executed_at && Date.now() - command.created_at < DAEMON_COMMAND_TTL_MS) {
      await ctx.scheduler.runAfter(SWITCH_CONTINUE_POLL_MS, internal.accountSwitch.enqueueSwitchContinue, args);
      return;
    }
    // A daemon that queues its continues against the machine's room says so
    // in its result, and sends each when there is room for it. A backup sent
    // now would resume every session at once, which is what took the eval
    // Mac down (ct-113255).
    if (command && daemonAdmitsContinues(command.result)) return;
    const conv = await ctx.db.get(conversationId);
    const clientId = args.client_ids?.[conversationId] ?? `acct-switch-${args.command_id}-${conversationId}`;
    // A continue already waiting is the retry. One already delivered under
    // this client id comes back from the dedupe inside enqueuePendingMessage,
    // so a daemon that did enqueue and a server backup do not double.
    // A session killed since the switch stays killed.
    if (conv && !refusesResume(conv, clientId) && !(await hasUndeliveredContinue(ctx, conv._id))) {
      await enqueuePendingMessage(ctx, conv, args.user_id, {
        content: "continue",
        client_id: clientId,
      });
    }
    if (args.index + 1 >= args.conversation_ids.length) return;
    await ctx.scheduler.runAfter(wakePace(await jobLagMs(ctx)).spacing, internal.accountSwitch.enqueueSwitchContinue, {
      user_id: args.user_id,
      command_id: args.command_id,
      conversation_ids: args.conversation_ids,
      index: args.index + 1,
      client_ids: args.client_ids,
    });
  },
});

// The recovery nudge for remote Macs: they run a COPY of the primary's
// credential and cannot /login themselves, so when that copy goes stale their
// sessions park on an auth banner ("Login expired") until a fresh push lands.
// The primary daemon calls this right after pushing a CHANGED credential —
// the causal event that makes recovery possible. Selection
// stays narrow on purpose: auth-kind banners only, conversations owned by
// remote devices only, inside the recent-incident window, subagents excluded.
export const reviveAuthBlockedOnRemotes = mutation({
  args: {
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");

    const devices: Doc<"devices">[] = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();
    const remoteIds = new Set(devices.filter((d) => d.is_remote === true).map((d) => d.device_id));
    if (remoteIds.size === 0) return { continued: 0 };
    const now = Date.now();
    const { online, primary } = await listOnlineDevices(ctx, userId, now);
    if (!autoRecoveryEnabled(primary)) return { continued: 0 };

    const { blocked } = await listBlockedConversations(ctx, userId, false);
    // Only remotes that are up: an offline owner would route the restart to
    // the primary, which cannot reach the session.
    const onlineRemotes = new Set(online.filter((d) => d.is_remote === true).map((d) => d.device_id));
    const targets = blocked.filter((c) => onClaudeAccount(c) && isRemoteAuthBlocked(c, onlineRemotes));
    // A process that read a signed-out login keeps it for its lifetime, so a
    // "continue" alone answers "Not logged in" again: the no-switch revive
    // restarts those sessions, and the resume reads the fresh credential.
    const res = await insertSwitchCommands(ctx, userId, {
      blocked: targets,
      online,
      primary,
      continueBlocked: true,
      now,
    });
    return { continued: res.routed };
  },
});

// ---------------------------------------------------------------------------
// Blocked-incident notification: one aggregated bell/push per park burst
// ---------------------------------------------------------------------------

// A fresh casualty inside the cooldown stays silent (the banner/pill already
// show it); past the cooldown a new park re-announces the incident.
const BLOCKED_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000;

// The debounced check: recount the blocked set at fire time and notify once
// per incident. Dedupe state lives on the user row (one write per incident):
// a park older than last_park_ts is already covered; a newer one inside the
// cooldown rides the existing banner; past the cooldown it announces again.
// The notification anchors on the newest blocked conversation and uses the
// session-STATE delivery (supersede, not stack), so the bell holds at most
// one "blocked" row and each new episode still raises a fresh push.
export const blockedNotifyCheck = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args) => {
    const { blocked } = await listBlockedConversations(ctx, args.user_id, false, true);
    // Top-level sessions only: a parked worker is its parent session's to
    // handle, and its park neither raises nor re-raises the push.
    const notice = blockedIncidentNotice(blocked.filter(raisesAccountNotice));
    if (!notice) return { notified: false, reason: "nothing_blocked" };
    const user = await ctx.db.get(args.user_id);
    if (!user) return { notified: false, reason: "no_user" };

    const now = Date.now();
    const state = user.blocked_notify_state;
    if (state && notice.newestPark <= state.last_park_ts) return { notified: false, reason: "covered" };
    if (state && now - state.last_notified_at < BLOCKED_NOTIFY_COOLDOWN_MS) {
      return { notified: false, reason: "cooldown" };
    }

    // Stamp BEFORE delivering so a racing duplicate check can't double-push.
    await ctx.db.patch(user._id, {
      blocked_notify_state: { last_notified_at: now, last_park_ts: notice.newestPark },
    });
    const delivered = await deliverSessionNotificationToParties(
      ctx,
      notice.anchor,
      "session_error",
      notice.title,
      notice.message,
    );
    return { notified: delivered };
  },
});

// ---------------------------------------------------------------------------
// Browser sign-in flow: the banner's "Sign in as <email>" CTA
// ---------------------------------------------------------------------------

// The web CTA: ask the primary daemon to run `claude auth login` (which opens
// the machine's browser on the OAuth page, pre-filled with the expired
// account's email). The device row's cc_login_flow field is the UI's state
// channel: this stamps it "pending"; the daemon's completeLoginFlow report
// flips it to confirmed/rejected.
export const requestLoginFlow = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
    // Relaunch over a live pending flow (the browser tab never opened or got
    // closed) — skips the pending gate here and tells the daemon to supersede
    // its running flow instead of joining it.
    force: v.optional(v.boolean()),
    // Sign into ONE saved profile again (its login expired): the credential
    // lands in that profile's own store and the machine's login is untouched.
    profile: v.optional(v.string()),
    // Sign the MACHINE in as this saved login of its own, instead of the one it
    // names: that one may be spent while this one has room (the blocked banner).
    email: v.optional(v.string()),
    // False when the person is on another device (the phone): the machine
    // opens no browser, and the flow finishes through its code-paste URL.
    open_browser: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");

    const now = Date.now();
    const target = args.device_id
      ? await findFlowDevice(ctx, userId, args.device_id, now)
      : (await listOnlineDevices(ctx, userId, now)).primary;
    if (!target) {
      throw new Error(
        args.device_id
          ? "That device's daemon is offline"
          : "No online daemon on a primary (non-remote) machine to run the sign-in",
      );
    }
    if (target.is_remote) {
      throw new Error(
        "Remote devices run a pushed copy of the primary's credential — sign in on the primary machine",
      );
    }

    // A fresh pending flow is already mid-OAuth in the browser — don't launch
    // a second one over it. (A stale pending row means the daemon died
    // mid-flow; starting over is exactly right.)
    const existing = target.cc_login_flow;
    const masks = await poolMasks(ctx, userId);
    if (!args.force && existing?.status === "pending" && now - existing.started_at < LOGIN_FLOW_STALE_MS) {
      return { device_id: target.device_id, email: masks.emailOf(existing.email, existing.profile), already_pending: true };
    }

    let email = target.cc_accounts?.active_email;
    const asked = args.email;
    const profile = masks.unName(args.profile, target.device_id);
    if (profile) {
      const row = target.cc_accounts?.profiles.find((p) => p.name === profile);
      if (!row) throw new Error(`No saved profile "${args.profile}" on that machine`);
      email = row.email;
    } else if (asked) {
      if (!target.cc_accounts?.profiles.some((p) => !p.pool_share_id && p.email === asked)) throw new Error("That login is not saved on that machine");
      email = asked;
    }
    await ctx.db.patch(target._id, {
      cc_login_flow: { status: "pending" as const, email, ...(profile ? { profile } : {}), started_at: now },
    });
    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "start_login" as const,
      args: JSON.stringify({
        email,
        ...(profile ? { profile } : {}),
        ...(args.force ? { force: true } : {}),
        ...(args.open_browser === false ? { open_browser: false } : {}),
      }),
      created_at: now,
      target_device_id: target.device_id,
    });
    return { command_id: commandId, device_id: target.device_id, email: masks.email(email), profile: masks.name(profile, target.device_id) };
  },
});

// The daemon's report of the pending flow's code-paste URL. It refines the
// pending stamp requestLoginFlow wrote and never restarts its clock.
export const reportLoginFlowUrl = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string(), url: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    const flow = device?.cc_login_flow;
    if (!device || flow?.status !== "pending" || !/^https:\/\//.test(args.url)) return;
    await ctx.db.patch(device._id, { cc_login_flow: { ...flow, url: args.url.slice(0, 4096) } });
  },
});

// The approval code the code-paste page showed, typed into the machine's
// waiting `claude auth login`. It travels in the clear: exchanging it needs
// the PKCE verifier, which never leaves that CLI process.
export const submitLoginCode = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string(), started_at: v.number(), code: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const now = Date.now();
    const device = await findFlowDevice(ctx, userId, args.device_id, now);
    if (!device) throw new Error("That device's daemon is offline");
    const flow = device.cc_login_flow;
    if (flow?.status !== "pending" || flow.started_at !== args.started_at || now - flow.started_at >= LOGIN_FLOW_STALE_MS) {
      throw new Error("This sign-in has ended. Start again.");
    }
    const code = oauthApprovalCode(args.code);
    return await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "start_login" as const,
      args: JSON.stringify({ login_code: code }),
      created_at: now,
      target_device_id: device.device_id,
    });
  },
});

// The daemon's outcome report. Confirmed additionally kicks off the recovery
// the user was promised: kill + continue every auth-blocked session owned by
// non-remote devices (the exact no-profile switch_account machinery the
// banner's "continue on current account" uses). Remote-owned sessions are
// deliberately excluded — their recovery is the credential push rail (the
// daemon pushes the fresh blob, and reviveAuthBlockedOnRemotes nudges them
// once it lands), and acting here would race a continue against a credential
// that hasn't arrived yet.
export const completeLoginFlow = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    status: v.union(v.literal("confirmed"), v.literal("rejected")),
    email: v.optional(v.string()),
    reason: v.optional(v.string()),
    // A profile sign-in changed one store, not the keychain: nothing on the
    // keychain login is revived by it.
    profile: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    if (!device) return { revived: 0 };

    const now = Date.now();
    let revived = 0;
    if (args.status === "confirmed" && !args.profile) {
      const allDevices: Doc<"devices">[] = await ctx.db
        .query("devices")
        .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
        .collect();
      const remoteIds = new Set(
        allDevices.filter((d) => d.is_remote === true).map((d) => d.device_id),
      );
      const online = allDevices.filter((d) => isDeviceOnline(d, now));
      const { blocked } = await listBlockedConversations(ctx, userId, false);
      const authBlocked = blocked.filter(
        (c) =>
          c.pending_api_error_kind === "auth" && onClaudeAccount(c) &&
          !(c.owner_device_id && remoteIds.has(c.owner_device_id)),
      );
      const res = await insertSwitchCommands(ctx, userId, {
        profile: undefined,
        blocked: authBlocked,
        online,
        primary: device,
        continueBlocked: true,
        now,
      });
      revived = res.routed;
    }

    const prior = device.cc_login_flow;
    const profile = args.profile ?? prior?.profile;
    await ctx.db.patch(device._id, {
      cc_login_flow: {
        status: args.status,
        email: args.email ?? prior?.email,
        ...(profile ? { profile } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
        started_at: prior?.started_at ?? now,
        finished_at: now,
        ...(args.status === "confirmed" ? { revived } : {}),
      },
    });
    return { revived };
  },
});

// The user's permanent "don't ever restart these" decision: clear the banner
// flag on the given conversations so they leave the blocked set for good (a
// session only re-enters by hitting a NEW banner). The web applies the same
// clear optimistically; this persists it.
export const acknowledgeBlocked = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_ids: v.array(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const convs: Doc<"conversations">[] = [];
    for (const convId of args.conversation_ids.slice(0, 200)) {
      const conv = await ctx.db.get(convId);
      if (!conv || conv.user_id.toString() !== userId.toString()) continue;
      if (conv.pending_api_error !== true) continue;
      convs.push(conv);
    }
    // A live line station's run waits on its park and re-stamps a cleared flag from the transcript
    // (restampStationPark), so a bare clear comes back on the runner's next poll. Never restarting a
    // station means stopping it: its run reads the hand killed and moves on.
    const parents = await parentsOf(ctx, convs);
    let stopped = 0;
    for (const conv of convs) {
      await ctx.db.patch(conv._id, { ...BLOCKED_FLAG_CLEAR, ...withoutKeptNote(conv) });
      if (isLiveStation(conv, parents)) {
        await ctx.scheduler.runAfter(0, internal.conversations.killDismissedStation, { user_id: conv.user_id, conversation_id: conv._id });
        stopped++;
      }
    }
    return { acknowledged: convs.length, stopped_stations: stopped };
  },
});

// Snapshot the device's CURRENTLY logged-in account as a named profile —
// the web Settings flow for enrolling an account without touching a terminal
// (the user /logins once, then clicks save). Executes daemon-side (the
// credential lives in that machine's keychain); the saved profile appears in
// the UI when the daemon's next heartbeat reports it.
export const saveAccountProfile = mutation({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    device_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    if (!isValidProfileName(args.name)) {
      throw new Error("Profile names: letters/digits/dot/dash/underscore, max 41 chars");
    }

    const { online, primary: freshestPrimary } = await listOnlineDevices(ctx, userId, Date.now());
    const target = args.device_id
      ? online.find((d: any) => d.device_id === args.device_id)
      : freshestPrimary;
    if (!target) {
      throw new Error(args.device_id ? "That device's daemon is offline" : "No online daemon to save the profile");
    }
    if (target.is_remote) {
      throw new Error("Remote devices run a pushed copy of the primary's credential — save profiles on the primary machine");
    }

    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "switch_account" as const,
      args: JSON.stringify({ save_as: args.name }),
      created_at: Date.now(),
      target_device_id: target.device_id,
    });
    return { command_id: commandId, device_id: target.device_id };
  },
});

// Forget a saved profile on a device — the web Settings remove button. The
// snapshot lives in that machine's keychain, so the actual deletion executes
// daemon-side; this eagerly drops the profile from the device's reported
// inventory so every client updates instantly. The heartbeat republishes the
// machine's real inventory each beat, so a failed daemon-side delete
// resurrects the row on its own. Removing the profile that covers the ACTIVE
// login is rejected here too (the daemon would refuse anyway — its auto-enroll
// re-saves the active login — but command errors never reach the web).
export const removeAccountProfile = mutation({
  args: {
    api_token: v.optional(v.string()),
    name: v.string(),
    device_id: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const name = (await poolMasks(ctx, userId)).unName(args.name, args.device_id);
    if (!isValidProfileName(name)) {
      throw new Error("Profile names: letters/digits/dot/dash/underscore, max 41 chars");
    }

    const { online } = await listOnlineDevices(ctx, userId, Date.now());
    const target = online.find((d) => d.device_id === args.device_id);
    if (!target) throw new Error("That device's daemon is offline");
    const accounts = target.cc_accounts;
    const profile = accounts?.profiles.find((p) => p.name === name);
    if (!accounts || !profile) throw new Error(`No saved profile "${args.name}" on that device`);
    if (profile.email && profile.email === accounts.active_email) {
      throw new Error(
        `"${args.name}" is that machine's active login — switch to another account first`,
      );
    }

    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "switch_account" as const,
      args: JSON.stringify({ remove: name }),
      created_at: Date.now(),
      target_device_id: target.device_id,
    });
    await ctx.db.patch(target._id, {
      cc_accounts: {
        ...accounts,
        profiles: accounts.profiles.filter((p) => p.name !== name),
      },
    });
    await setDeviceAccountNames(ctx, userId, target.device_id, { ...target, cc_accounts: { profiles: accounts.profiles.filter((p) => p.name !== name) } });
    return { command_id: commandId, device_id: target.device_id };
  },
});

// Direct push of a device's account inventory, bypassing the heartbeat cycle:
// the CLI calls this right after `cast accounts save`/`use` so the Settings
// page reflects the change the moment the command returns instead of on the
// next beat. Same payload the heartbeat carries (names/emails/tiers, never
// tokens). Only patches an EXISTING device row — the heartbeat remains the
// sole creator, so a stray publish can't fabricate device presence.
export const publishDeviceAccounts = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    cc_accounts: ccAccountsArgValidator,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    if (!device) return { published: false };
    // The command that publishes has no restart queue; only the daemon's heartbeat says what waits.
    const waiting = device.cc_accounts?.waiting_for_restart;
    await ctx.db.patch(device._id, { cc_accounts: { ...normalizeCcAccounts(args.cc_accounts), ...(waiting ? { waiting_for_restart: waiting } : {}) } });
    await setDeviceAccountNames(ctx, userId, args.device_id, { ...device, cc_accounts: normalizeCcAccounts(args.cc_accounts) });
    return { published: true };
  },
});

// ---------------------------------------------------------------------------
// Auto-switch: unattended switch & continue for limit-parked sessions
// ---------------------------------------------------------------------------

/**
 * The Codex reset credit this device may spend instead of switching accounts,
 * or null when there is nothing to offer. Three conditions, all required.
 *
 * A Codex session is among the parked ones. A reset credit clears a CODEX
 * account's windows, so redeeming one because a Claude session parked would
 * spend something finite on nothing AND delay the switch that would have
 * helped. Since ct-49676 the caller is the Codex pass of autoSwitchCheck,
 * which is handed the Codex parks alone — so this check now guards the seam
 * rather than holding the whole branch shut, and it stays because the offer
 * must be impossible to make for a set that has no Codex row in it.
 *
 * The human turned redemption on for this machine (`codex_reset_credit_auto` in
 * its config, reported through the heartbeat's device settings). A credit is
 * something they earned, so it is never spent for them by default.
 *
 * And the ACTIVE Codex login — the one the parked sessions are running — holds
 * at least one. A dormant profile's credit would need a switch to reach, which
 * is the thing this exists to avoid.
 *
 * The daemon re-checks its own config before spending, so a stale device row
 * can only ever propose.
 */
export function codexResetCreditOffer(
  device: Pick<Doc<"devices">, "settings" | "codex_accounts">,
  parked: Array<{ agent_type?: string }>,
): { profile: string; available: number } | null {
  if (!parked.some((c) => c.agent_type === "codex")) return null;
  if (device.settings?.codex_reset_credit_auto !== true) return null;
  const accounts = device.codex_accounts;
  const activeEmail = accounts?.active_email;
  if (!accounts || !activeEmail) return null;
  const active = accounts.profiles.find((p) => p.email === activeEmail);
  const available = active?.usage?.reset_credits?.available ?? 0;
  return active && available > 0 ? { profile: active.name, available } : null;
}

// The client id of the loop's continue for a limit-parked row: bucketed so a
// repeated pass inside the minute cannot queue a second row, and shared by
// the probe and the batches it releases (limit_probe.bucket).
function limitContinueClientIds(blocked: Array<{ _id: string }>, bucket: number): Record<string, string> {
  return Object.fromEntries(blocked.map((conv) => [conv._id, `auto-switch-continue-${conv._id}-${bucket}`]));
}

// The account loop's "continue" for limit-parked rows. One row goes out as it
// always did. Two or more go out in stages behind a probe (pickLimitProbe):
// the probe now, the rest from throttleContinueCheck once the probe has
// shown the account really has room, at the throttle pace. A cloud host's
// own pass (`deviceId`) does the same on the host's row. Returns the probe
// to store on the switch state (null when nothing was staged) and the
// booked tick, for the caller's state write.
async function continueLimitParks(
  ctx: { db: any; scheduler: { runAt: (at: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
  input: { blocked: Doc<"conversations">[]; online: Doc<"devices">[]; primary: Doc<"devices">; now: number; deviceId?: string },
): Promise<RecoveryDelivery & { restarted: number; probe: ReturnType<typeof pickLimitProbe>; throttle_check_at?: number }> {
  const { blocked, online, primary, now } = input;
  const picked = blocked.length > 1 ? pickLimitProbe(blocked, now) : null;
  const probe = picked && { ...picked, staged: blocked.map((c) => c._id) };
  const bucket = probe?.bucket ?? Math.floor(now / 60_000);
  const sending = probe ? blocked.filter((c) => c._id === probe.conversation_id) : blocked;
  const res = await insertSwitchCommands(ctx, userId, {
    profile: undefined,
    blocked: sending,
    online,
    primary,
    continueBlocked: true,
    now,
    continueClientIds: limitContinueClientIds(sending, bucket),
  });
  if (!probe) return { ...res, probe: null };
  const at = now + THROTTLE_CONTINUE_SPACING_MS;
  await ctx.scheduler.runAt(at, internal.accountSwitch.throttleContinueCheck, { user_id: userId, ...(input.deviceId ? { device_id: input.deviceId } : {}) });
  return { ...res, probe, throttle_check_at: at };
}

export const throttleContinueCheck = internalMutation({
  // device_id: the tick of one cloud host's own pass, which only releases
  // what that pass staged. slot: this tick's time was reserved (reserveWake).
  args: { user_id: v.id("users"), device_id: v.optional(v.string()), slot: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const { online, primary: laptop } = await listOnlineDevices(ctx, args.user_id, now);
    const primary = await recoveryFleet(ctx, args.user_id, args.device_id, online, releasingLaptop(online, laptop));
    if (!primary?.cc_auto_switch_state?.limit_probe) await pauseReleases(ctx, args.user_id, args.device_id, now);
    // A retry is a "continue" typed into the person's session: it runs only
    // under a recovery mode they chose, like every other automatic continue.
    if (!autoRecoveryEnabled(primary)) return { acted: "off" };
    const state = primary?.cc_auto_switch_state ?? {};
    const attempts = state.attempts ?? [];
    const writeState = async (extra: Record<string, unknown>) => {
      if (primary) await ctx.db.patch(primary._id, { cc_auto_switch_state: { ...state, ...extra } });
    };
    const again = { user_id: args.user_id, ...(args.device_id ? { device_id: args.device_id } : {}) };
    const book = async (at: number, extra: Record<string, unknown> = {}, slot = false) => {
      await ctx.scheduler.runAt(at, internal.accountSwitch.throttleContinueCheck, { ...again, ...(slot ? { slot } : {}) });
      await writeState({ ...extra, throttle_check_at: at });
    };
    const { blocked, uncapped, skipped } = await listBlockedConversations(ctx, args.user_id, false);
    const dismissed = args.device_id ? 0 : await dismissSkippedWorkersAutomatically(ctx, primary, skipped);
    const pace = wakePace(await jobLagMs(ctx));

    // A staged limit release in flight (continueLimitParks) comes first: the
    // probe's fate decides whether anything else leaves this tick.
    const probe = state.limit_probe;
    if (probe && primary) {
      // The rows this machine's pass staged: a host's parks are its own pass's.
      const hosts = new Set(online.filter(runsOwnFleet).map((d) => d.device_id));
      const pass = await readRecoveryPass(ctx, args);
      const accounts = primary.codex_accounts;
      const turns = recoveryTurns(pass, now,
        primary.cc_accounts?.profiles.find((p) => p.email === fleetAccount(primary.cc_accounts, now).email),
        accounts?.profiles.find((p) => p.email === accounts.active_email),
        state.last_action === "manual" ? state.last_action_at : undefined);
      // A fresh refusal still stops the release. Only the sessions selected
      // with this probe can receive its paced continues.
      const staged = probe.staged && new Set(probe.staged);
      const step = limitProbeStep(uncapped.filter((c) =>
        onClaudeAccount(c) && isPassPark(c, hosts, args.device_id) && (!staged || staged.has(c._id) || blockedAt(c) > probe.at) &&
        (c._id === probe.conversation_id || turns.waiting(c, probe.at))), probe, now, pace.batch);
      if (step.step === "reparked") {
        // The account is still spent. The account loop reads the new park
        // against the continue it already recorded (continueHasNewEvidence)
        // and lands on its exhausted branch, booked at the next known reset,
        // or on a switch where one is allowed.
        await writeState({ limit_probe: undefined, throttle_check_at: undefined });
        await ctx.scheduler.runAfter(0, internal.accountSwitch.autoSwitchCheck, { ...again, due_at: now });
        return { acted: "probe_reparked", dismissed, probe: probe.conversation_id };
      }
      if (step.step === "settling") {
        const at = now + THROTTLE_CONTINUE_SPACING_MS;
        await book(at);
        return { acted: "probe_settling", dismissed, probe: probe.conversation_id, next_check_at: at };
      }
      // All the person's machines take their turn in one line (reserveWake).
      // A session a person waits for does not stand in it.
      const inLine = (c?: Doc<"conversations">) => !!c && wakeRank(c) !== 0;
      if (!args.slot && inLine(step.batch[0])) {
        const at = await reserveWake(ctx, args.user_id, now, pace.spacing);
        if (at > now) {
          await book(at, {}, true);
          return { acted: "in_line", dismissed, remaining: step.batch.length + step.remaining, next_check_at: at };
        }
      }
      const res = await insertSwitchCommands(ctx, args.user_id, {
        profile: undefined,
        blocked: step.batch,
        online,
        primary,
        continueBlocked: true,
        now,
        continueClientIds: limitContinueClientIds(step.batch, probe.bucket),
      });
      await turns.record(ctx, uncapped, step.batch, res);
      if (step.remaining > 0) {
        const slot = inLine(step.next);
        const at = slot ? await reserveWake(ctx, args.user_id, now + pace.spacing, pace.spacing) : now + pace.spacing;
        await book(at, {}, slot);
        return { acted: "released", continued: res.messaged + res.restarted, dismissed, remaining: step.remaining, next_check_at: at };
      }
      await writeState({ limit_probe: undefined, throttle_check_at: undefined });
      state.limit_probe = undefined;
      if (step.batch.length > 0) {
        return { acted: "released", continued: res.messaged + res.restarted, dismissed, remaining: 0 };
      }
      // Nothing left to release: fall through to the paced throttle rows.
    }

    // The paced throttle rows of every machine are the person's tick's.
    if (args.device_id) return { acted: "nothing_staged" };

    const { batch, remaining, waiting, nextDueAt } = pickThrottleContinueBatch(blocked, now, attempts, { size: pace.batch });
    if (batch.length === 0) {
      if (nextDueAt !== null) {
        await book(Math.max(nextDueAt, now + 1000));
        return { acted: "wait", waiting, dismissed, next_check_at: nextDueAt };
      }
      if (primary && state.throttle_check_at) {
        await writeState({ throttle_check_at: undefined });
      }
      return { acted: "nothing_throttled", dismissed };
    }
    const res = await insertSwitchCommands(ctx, args.user_id, {
      profile: undefined,
      blocked: batch,
      online,
      primary,
      continueBlocked: true,
      now,
    });
    const nextAttempts = appendAttempts(attempts, batch.map((c) => throttleContinueAttemptKey(c._id)), now);
    if (remaining > 0 || waiting > 0) {
      const at = remaining > 0 ? now + pace.spacing : Math.max(nextDueAt ?? now, now + pace.spacing);
      await book(at, { attempts: nextAttempts });
      return { acted: "continued", continued: res.messaged + res.restarted, dismissed, remaining, waiting, next_check_at: at };
    }
    await writeState({ attempts: nextAttempts, throttle_check_at: undefined });
    return { acted: "continued", continued: res.messaged + res.restarted, dismissed, remaining: 0, waiting: 0 };
  },
});

// The primary machine's recovery flags, for the CLI (`cast usage`): what
// happens to a session on this machine when its account hits a limit. Token
// auth so a daemon-side caller can ask without a browser session.
export const recoveryStatus = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const { primary } = await listOnlineDevices(ctx, userId, Date.now());
    if (!primary) return null;
    return {
      device_id: primary.device_id,
      auto_switch: primary.cc_auto_switch === true,
      auto_continue: isAutoContinueEnabled(primary),
      ask_first: primary.cc_recovery_ask === true,
      mode: recoveryModeOf(primary),
      session_tokens: true,
    };
  },
});

// ---------------------------------------------------------------------------
// Per-session accounts: minted setup-tokens
// ---------------------------------------------------------------------------

// Start a mint on a device: stamp the pending state the web watches and hand
// the daemon a `mint` mode of switch_account (a mode, like save_as/remove, so
// daemons that predate it ignore it — they see no `profile`, no sessions —
// instead of failing an unknown command). The token is minted for ONE named
// saved profile; the person is guided to sign into that account in the
// browser, and the daemon proves the token is that account's before storing.
async function enqueueMintFlow(
  ctx: { db: any },
  userId: Id<"users">,
  target: Doc<"devices">,
  shown: string,
  opts: { force?: boolean; now: number },
): Promise<{ device_id: string; profile: string; email?: string; started_at: number; already_pending?: boolean; command_id?: Id<"daemon_commands"> }> {
  const { masks, wanted: { profile } } = await requestedLogin(ctx, userId, { profile: shown, device_id: target.device_id });
  const row = target.cc_accounts?.profiles.find((p) => p.name === profile);
  if (!row) throw new Error(`No saved profile "${shown}" on that machine`);
  const existing = target.cc_mint_flow;
  if (!opts.force && existing?.profile === profile && existing?.status === "pending" && opts.now - existing.started_at < MINT_FLOW_STALE_MS) {
    return { device_id: target.device_id, profile: shown, email: masks.emailOf(existing.email, existing.profile), started_at: existing.started_at, already_pending: true };
  }
  const startedAt = Math.max(opts.now, (existing?.started_at ?? 0) + 1);
  await ctx.db.patch(target._id, {
    cc_mint_flow: { status: "pending" as const, profile, email: row.email, started_at: startedAt },
  });
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "switch_account" as const,
    args: JSON.stringify({ mint: profile, mint_started_at: startedAt, force: true }),
    created_at: opts.now,
    target_device_id: target.device_id,
  });
  return { command_id: commandId, device_id: target.device_id, profile: shown, email: masks.email(row.email), started_at: startedAt };
}

async function mintTarget(ctx: { db: any }, userId: Id<"users">, deviceIdArg: string | undefined, now: number): Promise<Doc<"devices">> {
  const target = deviceIdArg
    ? await findFlowDevice(ctx, userId, deviceIdArg, now)
    : (await listOnlineDevices(ctx, userId, now)).primary;
  if (!target) {
    throw new Error(deviceIdArg ? "That device's daemon is offline" : "No online daemon on a primary (non-remote) machine");
  }
  if (target.is_remote) {
    throw new Error("Remote devices run a pushed copy of the primary's credential — mint on the primary machine");
  }
  return target;
}

// The web's "mint a token" / "try again" / "start over" button.
export const requestMintToken = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
    profile: v.string(),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const now = Date.now();
    const target = await mintTarget(ctx, userId, args.device_id, now);
    return await enqueueMintFlow(ctx, userId, target, args.profile, { force: args.force === true, now });
  },
});

export const cancelMintToken = mutation({
  args: { device_id: v.string(), started_at: v.number() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx);
    if (!userId) throw new Error("Authentication required");
    const device = await ctx.db.query("devices")
      .withIndex("by_user_device", q => q.eq("user_id", userId).eq("device_id", args.device_id)).first();
    if (!device) throw new Error("Unknown device");
    if (device.cc_mint_flow?.status !== "pending" || device.cc_mint_flow.started_at !== args.started_at) return;
    await ctx.db.patch(device._id, { cc_mint_flow: { ...device.cc_mint_flow, status: "cancelled", url: undefined, finished_at: Date.now() } });
    await ctx.db.insert("daemon_commands", {
      user_id: userId, command: "switch_account", target_device_id: device.device_id,
      created_at: Date.now(), args: JSON.stringify({ cancel_mint: true, mint_started_at: args.started_at }),
    });
  },
});

export const submitMintCode = mutation({
  args: {
    device_id: v.string(), started_at: v.number(),
    payload: v.object({ provider: v.string(), epk: v.string(), iv: v.string(), ct: v.string() }),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx);
    if (!userId) throw new Error("Authentication required");
    const device = await mintTarget(ctx, userId, args.device_id, Date.now());
    if (device.cc_mint_flow?.status !== "pending" || device.cc_mint_flow.started_at !== args.started_at
      || Date.now() - args.started_at >= MINT_FLOW_STALE_MS) throw new Error("This mint has ended. Start again.");
    if (args.payload.provider !== "claude-mint-code" || args.payload.ct.length > 8192) throw new Error("Invalid approval code");
    return await ctx.db.insert("daemon_commands", {
      user_id: userId, command: "switch_account", target_device_id: device.device_id,
      created_at: Date.now(), args: JSON.stringify({ mint_code: args.payload, mint_started_at: args.started_at }),
    });
  },
});

// The web's "remove token": the daemon deletes the token file; the profile
// falls back to its credential store on the next launch. The token itself
// stays valid until revoked at claude.ai.
export const removeSetupToken = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
    profile: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const now = Date.now();
    const target = await mintTarget(ctx, userId, args.device_id, now);
    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "switch_account" as const,
      args: JSON.stringify({ remove_token: (await poolMasks(ctx, userId)).unName(args.profile, target.device_id) }),
      created_at: now,
      target_device_id: target.device_id,
    });
    return { command_id: commandId, device_id: target.device_id, profile: args.profile };
  },
});

// The daemon's status report for a mint (pending with the sign-in URL once
// the browser page is known, then confirmed/rejected). The token itself never
// leaves the machine; its metadata arrives on the next heartbeat's
// cc_accounts.
export const reportMintFlow = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    status: v.union(v.literal("pending"), v.literal("confirmed"), v.literal("rejected")),
    profile: v.string(),
    email: v.optional(v.string()),
    reason: v.optional(v.string()),
    url: v.optional(v.string()),
    started_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    if (!device) return;
    const now = Date.now();
    const prior = device.cc_mint_flow;
    if (prior?.status !== "pending" || (args.started_at !== undefined && args.started_at !== prior.started_at)) return;
    // A pending report carrying the URL refines the pending stamp the request
    // wrote; it must not restart the clock or drop the email.
    if (args.status === "pending" && prior.profile !== args.profile) return;
    await ctx.db.patch(device._id, {
      cc_mint_flow: {
        status: args.status,
        profile: prior.profile,
        email: args.email ?? prior?.email,
        ...(args.reason ? { reason: args.reason } : {}),
        ...(args.url ? { url: args.url } : args.status === "pending" && prior.url ? { url: prior.url } : {}),
        started_at: prior.started_at,
        ...(args.status !== "pending" ? { finished_at: now } : {}),
      },
    });
  },
});

// Rollout compatibility for older web clients that still render the removed
// toggle. Every saved login carries sessions through its own credential store,
// provisioned by the daemon on its heartbeat; there is nothing to enable.
export const setSessionTokens = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    enabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return { enabled: true, mint: null };
  },
});

// The popover's / Settings' refresh button: ask a machine's daemon to re-probe
// every account's usage now — the active login, and every saved profile
// (rotating a lapsed dormant token first) — instead of at its next 5-minute
// tick. No state channel: the daemon heartbeats straight after, and the
// caller watches the profiles' `usage.fetched_at` advance.
export const requestUsageRefresh = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const now = Date.now();
    const { online, primary: freshestPrimary } = await listOnlineDevices(ctx, userId, now);
    const target = args.device_id ? online.find((d) => d.device_id === args.device_id) : freshestPrimary;
    if (!target) {
      throw new Error(args.device_id ? "That device's daemon is offline" : "No online daemon on a primary (non-remote) machine");
    }
    if (target.is_remote) {
      throw new Error("Remote devices mirror the primary's account — refresh on the primary machine");
    }
    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "switch_account" as const,
      args: JSON.stringify({ refresh_usage: true }),
      created_at: now,
      target_device_id: target.device_id,
    });
    return { command_id: commandId, device_id: target.device_id };
  },
});

// The recovery mode selector: one mutually exclusive choice for the person,
// so every machine they run recovers the same way (withPersonRecovery). "ask"
// recommends a switch and waits. "auto" rotates accounts without asking.
// "resume" waits for the window to reset on the same account. "off" parks and
// does nothing. Every mode but "off" resumes on the same account.
export const setRecoveryMode = mutation({
  args: {
    api_token: v.optional(v.string()),
    // Sent by clients from before the mode was per person; ignored.
    device_id: v.optional(v.string()),
    mode: v.union(v.literal("ask"), v.literal("auto"), v.literal("resume"), v.literal("off")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    await ctx.db.patch(userId, { cc_recovery_mode: args.mode });
    // A fresh mode starts a fresh incident history — no stale proposal or
    // attempt list carries across the change, on whichever machine holds one.
    const devices: Doc<"devices">[] = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();
    for (const d of devices) {
      if (d.cc_auto_switch_state) await ctx.db.patch(d._id, { cc_auto_switch_state: undefined });
    }
    // Ask and auto both act on sessions already parked: ask records a
    // recommendation now, auto switches now, rather than waiting for the next
    // limit event.
    if (args.mode === "ask" || args.mode === "auto") {
      await scheduleAutoSwitchCheck(ctx, userId);
    }
    return { mode: args.mode };
  },
});

// Switch ahead: on a machine whose sessions run on the fleet store, move the
// fleet off an account before it runs out rather than after sessions park on
// it. A switch there restarts nothing: new launches land on the new account,
// and a running session keeps its credential until it parks, when the
// recovery loop restarts it onto the store. Scheduled by the
// heartbeat whenever that machine reports new meters; auto recovery only, the
// same opt-in that lets the loop switch accounts after a park.
// The models a decision for this user's fleet weighs (fleetModels): the ones
// most of their Claude sessions run, read from the sessions active in the last
// half hour (the fleet a switch moves) plus any parked ones passed in, so a
// model-scoped week ("Fable") moves the fleet only when most of it runs that model.
const RUNNING_MODELS_WINDOW_MS = 30 * 60 * 1000;

export async function runningClaudeModels(
  ctx: { db: any },
  userId: Id<"users">,
  now: number,
  parked: readonly Doc<"conversations">[] = [],
): Promise<string[]> {
  const recent: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_user_updated", (q: any) => q.eq("user_id", userId).gt("updated_at", now - RUNNING_MODELS_WINDOW_MS))
    .order("desc")
    .take(100);
  const sessions = new Map<string, Doc<"conversations">>();
  for (const c of [...recent, ...parked]) sessions.set(String(c._id), c);
  // A profile session's subagents name its provider's models too.
  const profiled = new Set([...sessions.values()].filter((c) => !onClaudeAccount(c)).map((c) => String(c._id)));
  const counted = [...sessions.values()].filter((c) => onClaudeAccount(c) && !profiled.has(String(c.parent_conversation_id)));
  return fleetModels(counted.flatMap((c) => (c.agent_type !== "codex" && c.model ? [c.model] : [])));
}

export const switchAheadCheck = internalMutation({
  // device_id: a cloud host on its own fleet store (recoveryFleet).
  args: { user_id: v.id("users"), device_id: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const { online, primary: laptop } = await listOnlineDevices(ctx, args.user_id, now);
    const primary = await recoveryFleet(ctx, args.user_id, args.device_id, online, laptop);
    const accounts = primary?.cc_accounts;
    if (!primary || !accounts?.fleet_store || recoveryModeOf(primary) !== "auto") return { acted: "off" };
    const state = primary.cc_auto_switch_state ?? {};
    const fleet = fleetAccount(accounts, now);
    const models = await runningClaudeModels(ctx, args.user_id, now);
    const profiles = dropLineHostRefused(await poolUsageOverlay(ctx, args.user_id, accounts.profiles), primary, fleet.email);
    const fleetUsage = profiles.find((p) => p.email && p.email === fleet.email)?.usage;
    // The person just put the fleet here. Leaving it now continues the drain
    // onto the next account. In flight, the fleet email is still the account
    // they are leaving, and that meter's headroom must not pick the next hop.
    const manualHold = {
      now,
      fleetEmail: fleet.email,
      usage: fleetUsage,
      models,
      lastAction: state.last_action,
      lastActionAt: state.last_action_at,
      decision: state.last_decision,
    };
    if (holdsManualTarget(manualHold) || awaitsManualTarget(manualHold) || othersMovedHold(state, now)) return { acted: "stay" };
    const decision = decideSwitchAhead({
      now,
      fleetEmail: fleet.email,
      fleetSince: accounts.active_since,
      profiles,
      attempts: state.attempts ?? [],
      lastActionAt: state.last_action_at,
      models,
      choice: await accountChoice(ctx, primary, online, now),
    });
    if (!decision) return { acted: "stay" };
    await insertSwitchCommands(ctx, args.user_id, {
      profile: decision.profile,
      blocked: [],
      online,
      primary,
      continueBlocked: false,
      now,
    });
    await ctx.db.patch(primary._id, {
      cc_auto_switch_state: {
        ...state,
        last_action_at: now,
        last_action: `ahead:${decision.profile}`,
        attempts: appendAttempts(state.attempts, [...(fleet.profile ? [fleet.profile] : []), decision.profile], now),
      },
    });
    console.log(`switchAheadCheck: moving the fleet from "${fleet.profile ?? fleet.email}" to "${decision.profile}" before it runs out`);
    return { acted: "switch", profile: decision.profile };
  },
});

/**
 * The auto-switch decision. Runs debounced after a limit banner lands (and
 * self-schedules a re-check at the earliest known limit reset when every
 * account is spent). Preference order:
 *   1. no switch — the active account's 5h window rolled since the newest
 *      park, so a plain "continue" un-parks for free;
 *   2. switch — the saved profile with the most usage headroom that hasn't
 *      already parked sessions this window;
 *   3. exhausted — record it for the UI and re-check at the earliest reset.
 * Every action reuses the manual flow's machinery (the same daemon
 * switch_account command / continue enqueue), so auto and manual behave
 * identically at the execution layer.
 */
export const autoSwitchCheck = internalMutation({
  // device_id: the pass for one cloud host on its own fleet store
  // (recoveryFleet). The person's pass hands each such host that has parks a
  // pass of its own and leaves those hosts' Claude parks to it.
  // due_at: when an event-driven check came due; one pass covers every check
  // due before it (claimRecoveryPass).
  args: { user_id: v.id("users"), device_id: v.optional(v.string()), due_at: v.optional(v.number()), sweep_at: v.optional(v.number()), codex_command: v.optional(v.id("daemon_commands")) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const pass = await claimRecoveryPass(ctx, args, now);
    if (!pass) return { acted: "covered" };
    const { devices, online, primary: freshest } = await listOnlineDevices(ctx, args.user_id, now);
    // device_id selects a cloud fleet. A Codex receipt belongs to the laptop
    // that queued it, even when another laptop has since sent a heartbeat.
    const laptop = args.codex_command
      ? primaryOnlineDevice(online.filter(d => d.cc_auto_switch_state?.codex_pending?.command === args.codex_command))
      : freshest;
    if (args.codex_command && !laptop) {
      const pending = devices.find(d => d.cc_auto_switch_state?.codex_pending?.command === args.codex_command)?.cc_auto_switch_state?.codex_pending;
      if (pending && now - pending.at < DAEMON_COMMAND_TTL_MS) {
        await ctx.scheduler.runAfter(5000, internal.accountSwitch.autoSwitchCheck, args);
        return { acted: "wait" };
      }
      return { acted: "stay" };
    }
    const ownFleetHosts = new Set(online.filter(runsOwnFleet).map((d) => d.device_id));
    const hostPass = !!args.device_id;
    const listedAll = await listBlockedConversations(ctx, args.user_id, false);
    if (!hostPass) {
      await noteKept(ctx, listedAll.kept);
      // Only a host with something to recover, or an ended incident to clear
      // off its row, needs a pass: one for each of 15 idle hosts on every park
      // was most of the scheduler's work in the 2026-12-21 backlog.
      const parkedOn = new Set([...listedAll.uncapped, ...listedAll.skipped].filter((c) => c.agent_type !== "codex").map((c) => c.owner_device_id));
      for (const { device_id, cc_auto_switch_state: host } of online) {
        if (!ownFleetHosts.has(device_id)) continue;
        if (!parkedOn.has(device_id) && !host?.exhausted_at && host?.last_decision?.kind !== "propose") continue;
        await ctx.scheduler.runAfter(0, internal.accountSwitch.autoSwitchCheck, { user_id: args.user_id, device_id, due_at: now });
      }
    }
    // Before anything can end the pass: a limit message is a fact about the
    // account, whether or not this machine may act on it. The person's pass
    // reads every machine, so one that has gone offline since, is kept for its
    // records or has recovery off still tells the others.
    await recordLimits(ctx, args.user_id, hostPass ? devices.filter((d) => d.device_id === args.device_id) : devices,
      [...listedAll.uncapped, ...listedAll.skipped, ...listedAll.kept], now);
    // Every re-check this pass books is for the same machine.
    const again = { user_id: args.user_id, ...(args.sweep_at !== undefined ? { sweep_at: args.sweep_at } : {}), ...(args.device_id ? { device_id: args.device_id } : {}) };
    const primary = await recoveryFleet(ctx, args.user_id, args.device_id, online, laptop);
    if (!primary) return { acted: "off" };
    // Ask-first: never change the account without the human approving. A
    // switch the loop would take becomes a PROPOSAL instead (recorded on the
    // state, surfaced by the park card). Same-account resume still runs.
    // Read through recoveryModeOf so the server, the web selector and the CLI
    // agree on what an unset machine does — ask-first is the default, and a
    // machine that never chose must not switch unannounced.
    const mode = recoveryModeOf(primary);
    const askFirst = mode === "ask";
    const allowSwitch = mode === "auto";
    let state = primary.cc_auto_switch_state ?? {};
    // A card press authorizes one continue even with automatic recovery off.
    // The command receipt can precede the heartbeat that identifies the new
    // login. Wait for both before deciding whether the process needs a restart.
    const pendingMove = state.codex_pending;
    if (pendingMove?.resume) {
      const { id, owner, parked_at, client_id } = pendingMove.resume;
      const command = await ctx.db.get(pendingMove.command);
      const expired = now - pendingMove.at >= DAEMON_COMMAND_TTL_MS;
      const ready = command?.executed_at && primary.codex_accounts?.active_email === pendingMove.to &&
        followsCodexLogin(owner, primary, online);
      if (!expired && command && !command.error && !ready) {
        await ctx.scheduler.runAfter(5000, internal.accountSwitch.autoSwitchCheck, { ...again, codex_command: pendingMove.command });
        return { acted: "wait" };
      }
      await ctx.db.patch(primary._id, { cc_auto_switch_state: { ...state, codex_pending: undefined } });
      if (mode !== "off") await ctx.scheduler.runAfter(AUTO_SWITCH_COOLDOWN_MS, internal.accountSwitch.autoSwitchCheck, again);
      const park = [...listedAll.uncapped, ...listedAll.skipped].find(c => c._id === id);
      if (!expired && ready && !command.error && park && blockedAt(park) === parked_at &&
          park.agent_type === "codex" && onCodexLogin(park) && park.pending_api_error_kind === "limit" &&
          (park.owner_device_id ?? primary.device_id) === owner) {
        await insertSwitchCommands(ctx, args.user_id, {
          profile: undefined, blocked: [park], online, primary, now, continueBlocked: true,
          continueClientIds: client_id ? { [id]: client_id } : undefined,
        });
        return { acted: "codex_continue", conversations: 1 };
      }
      return { acted: "stay" };
    }
    if (mode === "off") return { acted: "off" };
    // Before any selection: a person's switch is still the account, including
    // while the fleet file has not moved yet. Acting here would resume the
    // parked sessions on the account they are leaving, or hop to another, and
    // dismiss the workers the switch is about to continue.
    const heldFleet = fleetAccount(primary.cc_accounts, now);
    const heldProfiles = await poolUsageOverlay(ctx, args.user_id, primary.cc_accounts?.profiles ?? []);
    const manualHold = {
      now,
      fleetEmail: heldFleet.email,
      usage: heldProfiles.find((p) => p.email && p.email === heldFleet.email)?.usage,
      lastAction: state.last_action,
      lastActionAt: state.last_action_at,
      decision: state.last_decision,
    };
    // Only a confirmed move spends the target for this incident. A refusal
    // leaves it eligible, with the ordinary action cooldown between commands.
    if (state.codex_pending) {
      const pending = state.codex_pending;
      const command = await ctx.db.get(pending.command);
      const changed = primary.codex_accounts?.active_email === pending.to;
      if (changed || command?.executed_at || command?.error || now - pending.at > DAEMON_COMMAND_TTL_MS) {
        state = {
          ...state, codex_pending: undefined,
          codex_decision: changed ? pending.decision : state.codex_decision,
          attempts: changed || (command?.executed_at && !command.error)
            ? appendAttempts(state.attempts ?? [], pending.keys, pending.at) : state.attempts,
        };
        await ctx.db.patch(primary._id, { cc_auto_switch_state: state });
      }
    }
    const attempts = state.attempts ?? [];
    // Book the next check, unless one is already booked that lands sooner.
    const followUp = { ...again, sweep_at: args.sweep_at ?? now };
    const bookRecheck = async (at: number, check = again) => {
      if (state.next_check_at && state.next_check_at > now && at >= state.next_check_at) return;
      await ctx.scheduler.runAt(at, internal.accountSwitch.autoSwitchCheck, check);
      await ctx.db.patch(primary._id, { cc_auto_switch_state: { ...state, next_check_at: at } });
    };
    // Still on its way, nothing is acted on: look again once it has landed or
    // expired, because the parks are already stamped and book no check.
    const inFlightUntil = (state.last_action_at ?? 0) + MANUAL_SWITCH_FLIGHT_MS;
    if (awaitsManualTarget(manualHold)) {
      await bookRecheck(inFlightUntil + 5_000);
      return { acted: "stay" };
    }
    // Landed: the switch's own paced continues bring back what was parked when
    // it was pressed. A session that parked after it (one still running on the
    // account left behind) is in none of them, so this pass continues it.
    const held = holdsManualTarget(manualHold);
    // The same for sessions a person just moved on another machine: this pass
    // would pick them another account, or dismiss the workers beside them.
    const heldUntil = othersMovedHold(state, now);
    if (heldUntil) {
      await bookRecheck(heldUntil + 5_000);
      return { acted: "cooldown" };
    }
    const inThisPass = (c: Doc<"conversations">) => isPassPark(c, ownFleetHosts, args.device_id) && (!held || blockedAt(c) > state.last_action_at!);
    const listed = { blocked: listedAll.uncapped.filter(inThisPass), skipped: listedAll.skipped.filter(inThisPass) };
    if (held && !listed.blocked.length && !listed.skipped.length) return { acted: "stay" };
    // A worker stopped on a limit is evidence about the account, and its
    // parent is the session to recover (workerParks): the parent stands in
    // for it below, and the worker stays blocked until the pass acts on it.
    const { workers, parents, stations } = await workerParks(ctx, primary, listed.skipped, listed.blocked);
    const skipped = listed.skipped.filter((c) => !workers.includes(c) && !stations.includes(c));
    const releaseWorkers = () => dismissSkippedWorkers(ctx, workers);
    // Before any account decision: the workers this pass will not act on leave
    // the blocked set now, whatever the pass decides about the rest.
    const dismissed = await dismissSkippedWorkersAutomatically(ctx, primary, skipped);
    // Continue-only mode acts on the current incident alone: a park older than
    // a full session window has already sat through a reset the user could
    // have used — resuming it now spends the fresh window on abandoned work.
    // (With auto-switch on the user opted into the wider BLOCKED_WINDOW_MS revive.)
    const recentEnough = (c: Doc<"conversations">): boolean =>
      allowSwitch || blockedAt(c) >= now - AUTO_CONTINUE_WINDOW_MS;
    const actable = (c: Doc<"conversations">): boolean => onClaudeAccount(c) && recentEnough(c) &&
      (c.pending_api_error_kind === "limit"
        ? c.agent_type !== "codex" || onCodexLogin(c)
        : c.pending_api_error_kind === "auth" && (!c.owner_device_id || c.owner_device_id === primary.device_id));
    // Let the paced batches finish before another pass can replace their probe.
    // Their next tick starts as late as every other job.
    if (state.limit_probe && state.throttle_check_at && state.throttle_check_at >= now - THROTTLE_CONTINUE_SPACING_MS - ((await jobLagMs(ctx)) ?? 0)) {
      await bookRecheck(Math.max(now, state.throttle_check_at) + THROTTLE_CONTINUE_SPACING_MS);
      return { acted: "probe_settling" };
    }
    const activeEmail = heldFleet.email;
    const activeProfiles = dropLineHostRefused(heldProfiles, primary, activeEmail);
    const activeProfile = activeProfiles.find((p) => p.email && p.email === activeEmail);
    const codex = primary.codex_accounts;
    const turns = recoveryTurns(pass, now, activeProfile, codex?.profiles.find((p) => p.email === codex.active_email), held ? state.last_action_at : undefined);
    const parks = listed.blocked.filter(actable);
    // A dead login needs a switch. Leave those slots for sessions we can resume.
    const auth = parks.filter((c) => c.pending_api_error_kind === "auth");
    const dead = allowSwitch ? 0 : splitAuthParks(auth, primary, attempts, now).dead.length;
    const candidates = dead ? parks.filter((c) => c.pending_api_error_kind !== "auth") : parks;
    const { taken, left } = capPass(await turns.candidates(ctx, candidates, args.sweep_at), MAX_REVIVE);
    const recordContinue = (rows: Doc<"conversations">[], res: RecoveryDelivery & { probe: { conversation_id: string } | null }) =>
      turns.record(ctx, listed.blocked, res.probe ? rows.filter((c) => c._id === res.probe?.conversation_id) : rows, res);
    const blocked = [...taken, ...[...parents, ...stations].filter(actable)];
    const limitBlocked = blocked.filter((c) => c.pending_api_error_kind === "limit");
    // A park is evidence about the account the session RAN on, and a Codex
    // session does not run on a Claude account: its window, its reset time and
    // its reset credit are all Codex's. So each provider gets its own pass of
    // the SAME decision (decideAutoSwitch), fed its own inventory — never one
    // decision reading Claude meters for every park. Feeding a Codex park to
    // the Claude pass would continue it the moment ANY Claude account had
    // headroom, straight back into its own spent window (a re-park every
    // cooldown, forever), and could spend a Claude account's week on sessions
    // a Claude switch cannot reach.
    const recordsHosts = new Set(online.filter(isRecordsReservation).map(d => d.device_id));
    const codexLimit = limitBlocked.filter(c => c.agent_type === "codex" && !recordsHosts.has(c.owner_device_id ?? primary.device_id));
    // A refusal gives the park a new timestamp. Keep the probe spent until
    // the host has no remaining limit park, even across capped batches.
    const probed = state.codex_unmetered_hosts ?? [];
    const stillParked = probed.filter(id => listedAll.uncapped.some(c =>
      c.owner_device_id === id && c.agent_type === "codex" && onCodexLogin(c) && c.pending_api_error_kind === "limit"));
    if (stillParked.length !== probed.length) {
      state = { ...state, codex_unmetered_hosts: stillParked.length ? stillParked : undefined };
      await ctx.db.patch(primary._id, { cc_auto_switch_state: state });
    }
    const proposeCodex = async (proposal: typeof state.codex_proposal) => {
      if (JSON.stringify(state.codex_proposal) === JSON.stringify(proposal)) return;
      state = { ...state, codex_proposal: proposal };
      await ctx.db.patch(primary._id, { cc_auto_switch_state: state });
    };
    if (!askFirst || !codexLimit.length) await proposeCodex(undefined);
    // A park on one model's week ("Fable limit") moves the fleet only when
    // most of the fleet runs that model (fleetModels): one Fable session
    // hopped an Opus fleet across three accounts every few minutes
    // (2026-11-21). Otherwise, with switching on, it moves alone onto an
    // account whose meter proves room on that model (pinModelLimitParks); with
    // none, it waits for its reset or a model change on its card.
    // The models come from the busiest sessions, whose writes fail this commit,
    // so they are read only when a park needs them.
    const claudeParks = limitBlocked.filter((c) => c.agent_type !== "codex");
    const split = await splitModelLimitParks(ctx, claudeParks, claudeParks.length ? await runningClaudeModels(ctx, args.user_id, now) : []);
    // Once the active account has room on this model again, continue there.
    const claudeLimit = split.fleet;
    const minority: typeof split.minority = [];
    for (const park of split.minority) {
      if (turns.recoveredModel(park.conv, park.family)) claudeLimit.push(park.conv);
      else minority.push(park);
    }
    const pinned = allowSwitch ? await pinModelLimitParks(ctx, args.user_id, { parks: minority, online, primary, now }) : [];
    await turns.record(ctx, listed.blocked, minority.map((p) => p.conv), { sentIds: pinned.map((p) => p.conversation_id) });
    const authParks = blocked.filter((c) => c.pending_api_error_kind === "auth");
    const { restart: authRestart, dead: authDead } = splitAuthParks(
      authParks,
      primary,
      attempts,
      now,
    );
    // `dead` counts the parks left out of `blocked` above, so a limit park still sees the login is dead.
    const activeDead = dead > 0 || authDead.length > 0;
    const authSwitch = allowSwitch && activeDead ? authParks : [];
    const targets = [...claudeLimit, ...authSwitch];
    if (targets.length === 0 && authRestart.length === 0 && codexLimit.length === 0) {
      if (authParks.length > 0 && !activeDead) {
        const retryAt = now + AUTO_SWITCH_PROBE_RETRY_MS;
        await bookRecheck(retryAt);
        return { acted: "wait", next_check_at: retryAt };
      }
      // Nothing is parked, so there is nothing left to ask about: a proposal
      // outliving its incident would greet the next, unrelated park with an
      // ask about an account nobody chose for it.
      const staleAsk = state.last_decision?.kind === "propose";
      if (state.exhausted_at || staleAsk) {
        state = { ...state, exhausted_at: undefined, last_decision: staleAsk ? undefined : state.last_decision };
        await ctx.db.patch(primary._id, { cc_auto_switch_state: state });
      }
      if (left && minority.length) await bookRecheck(now + AUTO_SWITCH_COOLDOWN_MS + 5_000, followUp);
      return pinned.length ? { acted: "model_pin", dismissed, pinned } : { acted: "nothing_blocked", dismissed };
    }
    // Auto mode switches on its own. A proposal left over from ask mode would
    // keep the banner waiting for an approval that is not how this machine
    // recovers. Drop it before any early return so a cooldown cannot preserve it.
    if (!askFirst && state.last_decision?.kind === "propose") {
      state = { ...state, last_decision: undefined };
      await ctx.db.patch(primary._id, { cc_auto_switch_state: state });
    }
    // A pass under a person's hold leaves their switch as the last action (recordAction), so its own is read here.
    const lastActedAt = held ? Math.max(state.last_action_at!, ...attempts.map((a) => a.at)) : state.last_action_at;
    if (lastActedAt && now - lastActedAt < AUTO_SWITCH_COOLDOWN_MS) {
      // A recent action is still settling — but don't just drop this check: a
      // session that re-parks DURING the cooldown stamps its banner now and
      // never again, so book a follow-up right after the cooldown expires
      // (deduped via next_check_at, cleared whenever an action is taken).
      const retryAt = lastActedAt + AUTO_SWITCH_COOLDOWN_MS + 5_000;
      await bookRecheck(retryAt);
      return { acted: "cooldown" };
    }

    // What the human sees on the meter that closed, and where the loop would
    // move — the reason every switch/proposal is recorded with, so the park
    // card can explain the account change instead of it happening silently.
    const buildDecision = (kind: RecoveryDecisionKind, target?: DecisionTarget) =>
      recoveryDecision(primary.cc_accounts, kind, claudeLimit.length + authSwitch.length, now, target);

    const recordAction = async (
      action: string,
      profileKeys: string[],
      nextCheckAt?: number,
      decisionRecord?: ReturnType<typeof buildDecision>,
    ) => {
      await ctx.db.patch(primary._id, {
        cc_auto_switch_state: {
          ...state,
          // Bringing back a late park does not end the person's hold on the account they picked: only a move off it does.
          ...(held && !action.startsWith("switch:") ? {} : { last_action_at: now, last_action: action, last_decision: decisionRecord ?? state.last_decision }),
          attempts: appendAttempts(attempts, profileKeys, now),
          exhausted_at: undefined,
          next_check_at: nextCheckAt,
        },
      });
    };

    // The parks an action leaves behind: those past the cap, and the other
    // provider's, which wait their turn (one recovery at a time per machine,
    // which is what the cooldown is for). Book the follow-up when we take the
    // action, because nothing else will: the rows are already stamped, so no
    // new banner will schedule a check, and the late ones are covered.
    const bookFollowUp = async (otherProvider: number): Promise<number | undefined> => {
      if (left + otherProvider === 0) return undefined;
      const at = now + AUTO_SWITCH_COOLDOWN_MS + 5_000;
      await ctx.scheduler.runAt(at, internal.accountSwitch.autoSwitchCheck, followUp);
      return at;
    };

    // Keep account attempts separate even when two providers use the same
    // profile name. Only the primary owns the grant. Remote followers get
    // the updated login through the normal host transfer before their retry.
    const runCodexPass = async () => {
      const soleParks = targets.length === 0;
      const accounts = primary.codex_accounts;
      const from = accounts?.active_email;
      // A separate laptop, or a host that kept its own login, cannot
      // supply evidence about this grant or resume on its replacement.
      const followers = codexLimit.filter(c => followsCodexLogin(c.owner_device_id, primary, online));
      const resumeCodex = async (rows: typeof codexLimit, key: string) => {
        const res = await continueLimitParks(ctx, args.user_id, { blocked: rows, online, primary, now });
        if (res.probe) state = { ...state, limit_probe: res.probe, throttle_check_at: res.throttle_check_at };
        await recordContinue(rows, res);
        await recordAction("codex_continue", [key], await bookFollowUp(targets.length + codexLimit.length - rows.length));
        return { acted: "codex_continue", conversations: rows.length, restarted: res.restarted };
      };
      // Other machines keep their own grant. A reading there can justify a
      // continue there, never a change to the primary machine's account.
      const independent = codexLimit.filter(c => !followers.includes(c));
      const probeAt = now + AUTO_SWITCH_PROBE_RETRY_MS;
      for (const owner of online) {
        const rows = independent.filter(c => c.owner_device_id === owner.device_id);
        if (!rows.length) continue;
        const own = owner.codex_accounts;
        const meter = own?.profiles.find(p => p.email === own.active_email)?.usage ?? owner.codex_usage;
        const key = AUTO_SWITCH_CODEX_CONTINUE_KEY + ":" + owner.device_id;
        const parkedAt = Math.max(...rows.map(blockedAt));
        const last = attempts.filter(a => a.profile === key).reduce((t, a) => Math.max(t, a.at), 0);
        if (meter && (meter.session || meter.weekly)) {
          const decision = decideAutoSwitch({
            now, parkedAt, activeEmail: owner.device_id, activeSince: own?.active_since,
            profiles: [{ name: owner.device_id, email: owner.device_id, usage: meter }],
            attempts, allowSwitch: false, continueKey: key,
          });
          if (decision.action === "continue") return resumeCodex(rows, key);
        } else if (!stillParked.includes(owner.device_id) && last < parkedAt && now - parkedAt >= AUTO_SWITCH_ATTEMPT_EVIDENCE_MS) {
          state = { ...state, codex_unmetered_hosts: [...stillParked, owner.device_id] };
          return resumeCodex(rows.slice(0, 1), key);
        }
      }
      if (!followers.length || state.codex_pending) {
        await proposeCodex(undefined);
        if (!soleParks) return { retry_at: probeAt };
        await bookRecheck(probeAt);
        return { acted: "wait", next_check_at: probeAt };
      }
      const candidates = accounts?.profiles ?? [];
      const profiles = candidates.filter(p =>
        p.email === from || freshCodexMeter(p.usage, now)
      ).map(p => ({ ...p, name: "codex:" + p.name }));
      const codexDecision = decideAutoSwitch({
        now,
        resetCredit: codexResetCreditOffer(primary, followers),
        parkedAt: Math.max(...followers.map(blockedAt)),
        activeEmail: primary.codex_accounts?.active_email,
        activeSince: primary.codex_accounts?.active_since,
        profiles,
        attempts,
        allowSwitch: (allowSwitch || askFirst) && !!accounts?.can_switch && !!from && candidates.filter(p => p.email === from).length === 1,
        continueKey: AUTO_SWITCH_CODEX_CONTINUE_KEY,
      });

      if (codexDecision.action === "switch" && from) {
        const target = accounts?.profiles.find(p => "codex:" + p.name === codexDecision.profile);
        if (!target?.email) throw new Error("Missing Codex switch target");
        if (askFirst) {
          await proposeCodex({ profile: target.name, from, to: target.email, count: followers.length });
          if (!soleParks) return { retry_at: probeAt };
          await bookRecheck(probeAt);
          return { acted: "codex_proposed", profile: target.name, conversations: followers.length };
        }
        const commandId = await ctx.db.insert("daemon_commands", codexCommand(primary, target.name, from, target.email, now));
        const retryAt = now + AUTO_SWITCH_COOLDOWN_MS + 5_000;
        const outgoing = profiles.filter(p => p.email === from).map(p => p.name);
        state = { ...state, codex_pending: {
          command: commandId, at: now, keys: [codexDecision.profile, ...outgoing], to: target.email,
          decision: recoveryDecision(accounts, "switch", followers.length, now, target),
        } };
        await recordAction("codex_switch:" + target.name, [], retryAt);
        await ctx.scheduler.runAt(retryAt, internal.accountSwitch.autoSwitchCheck, { ...again, codex_command: commandId });
        return { acted: "codex_switch", profile: target.name, conversations: followers.length, commandId };
      }

      await proposeCodex(undefined);
      if (codexDecision.action === "redeem_reset_credit") {
        // Spend the credit on the machine that holds the login, then revive the
        // parked sessions on the SAME account. The daemon owns both halves (it
        // re-checks its own config before spending and skips the revive when
        // the redeem refused), so this is one command.
        const commandId = await ctx.db.insert("daemon_commands", {
          user_id: args.user_id,
          command: "switch_account" as const,
          args: JSON.stringify({
            codex_reset_credit: { profile: codexDecision.profile },
            conversation_ids: followers.map((c) => c._id),
            session_ids: Object.fromEntries(followers.map((c) => [c._id, c.session_id])),
            continue_blocked: true,
          }),
          created_at: now,
          target_device_id: primary.device_id,
        });
        const retryAt = now + AUTO_SWITCH_COOLDOWN_MS + 5_000;
        await recordAction(
          `redeem_reset_credit:${codexDecision.profile}`,
          [resetCreditAttemptKey(codexDecision.profile)],
          retryAt,
        );
        // A redeem that buys nothing must not strand the sessions.
        await ctx.scheduler.runAt(retryAt, internal.accountSwitch.autoSwitchCheck, again);
        console.log(
          `autoSwitchCheck: redeeming a Codex reset credit on "${codexDecision.profile}" for ${followers.length} parked conversation(s)`,
        );
        return { acted: "redeem_reset_credit", profile: codexDecision.profile, conversations: followers.length, commandId };
      }

      if (codexDecision.action === "continue") return resumeCodex(followers, AUTO_SWITCH_CODEX_CONTINUE_KEY);

      // Nothing to do for Codex right now, so hand back WHEN to look again:
      // Codex's own window reset, or the probe cadence.
      const retryAt = Math.min(independent.length ? probeAt : Infinity,
        codexDecision.action === "wait" || codexDecision.action === "exhausted" ? codexDecision.retry_at : probeAt);
      // With Claude parks still to decide, that flow answers and owns the
      // booking — but it must book on the EARLIER of the two clocks. A Codex
      // park slept on the Claude account's reset would wait hours for a window
      // that says nothing about it (the 2026-09-03 "booked at the wrong
      // account's reset" gap, one provider over).
      if (!soleParks) return { retry_at: retryAt };
      await bookRecheck(retryAt);
      return { acted: codexDecision.action, next_check_at: retryAt };
    };

    if (authRestart.length > 0) {
      await insertSwitchCommands(ctx, args.user_id, {
        profile: undefined,
        blocked: authRestart,
        online,
        primary,
        continueBlocked: true,
        now,
      });
      const retryAt = now + AUTO_SWITCH_COOLDOWN_MS + 5_000;
      await recordAction("auth_restart", authRestart.map((c) => authRestartAttemptKey(c._id)), retryAt);
      await ctx.scheduler.runAt(retryAt, internal.accountSwitch.autoSwitchCheck, again);
      console.log(
        `autoSwitchCheck: restarting ${authRestart.length} auth-parked conversation(s) on the current login`,
      );
      return { acted: "auth_restart", conversations: authRestart.length };
    }

    let codexRetryAt: number | undefined;
    if (codexLimit.length > 0) {
      const viaCodex = await runCodexPass();
      if ("acted" in viaCodex) return viaCodex;
      codexRetryAt = viaCodex.retry_at;
    }

    // The soonest either provider is worth another look.
    const withCodexRetry = (at: number): number => Math.min(at, codexRetryAt ?? at);

    // A park is read as a fact about the account the session ran on: the
    // owning device's active login unless the row pins another account's
    // token. Only the former can wait on the active account's windows.
    const onlineById = new Map(online.map((d) => [d.device_id, d]));
    const parksOnActive = targets.filter((c) =>
      parkedOnActiveAccount(c, (c.owner_device_id && onlineById.get(c.owner_device_id)) || primary, now),
    );
    // The models the fleet mostly runs, parked sessions included: an
    // account's model-scoped week counts only for those (fleetModels).
    const fleetModelIds = await runningClaudeModels(ctx, args.user_id, now, targets);
    const choice = await accountChoice(ctx, primary, online, now);
    const decision = decideAutoSwitch({
      now,
      // No resetCredit: a Codex reset credit clears a CODEX account's windows
      // and does nothing for a Claude session. The Codex pass above is the only
      // place it can be offered, so the wrong-provider redeem is impossible by
      // construction rather than by a filter that could be dropped.
      parkedAt: Math.max(...targets.map(blockedAt)),
      activeParkedAt: parksOnActive.length ? Math.max(...parksOnActive.map(blockedAt)) : null,
      activeEmail,
      activeSince: primary.cc_accounts?.active_since,
      profiles: activeProfiles,
      attempts,
      allowSwitch,
      // A dead login (splitAuthParks) means "continue" can't help even the
      // limit-parked sessions until the machine has a live account.
      activeDead,
      models: fleetModelIds,
      choice,
    });

    if (decision.action === "wait") {
      // The active account just changed and its meter hasn't been read since.
      // The daemon probes right after a switch; look again once that lands.
      // Not an action: no cooldown, no attempt, exhausted_at untouched.
      const retryAt = withCodexRetry(decision.retry_at);
      await bookRecheck(retryAt);
      return { acted: "wait", next_check_at: retryAt };
    }

    // The loop would leave the account the person picked, or wait for a reset,
    // for want of a fresh reading. While their hold stands it stays, and each
    // late park gets one continue there. The hold already refused a near-limit account.
    const stayForManual = (decision.action === "switch" || decision.action === "exhausted") && holdsManualTarget({
      now,
      fleetEmail: activeEmail,
      usage: activeProfiles.find((p) => p.email && p.email === activeEmail)?.usage,
      models: fleetModelIds,
      lastAction: state.last_action,
      lastActionAt: state.last_action_at,
      decision: state.last_decision,
    });
    const resumable = stayForManual ? claudeLimit.filter((c) => !turns.triedUnderHold(c)) : claudeLimit;
    if (stayForManual && resumable.length === 0) {
      // The account refused them all. Another continue needs evidence, which
      // decideAutoSwitch reads as "continue": a later reading or a reset.
      const retryAt = withCodexRetry(now + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS);
      await bookRecheck(retryAt);
      return { acted: "wait", next_check_at: retryAt };
    }
    if (decision.action === "continue" || stayForManual) {
      // Same no-switch revive the banner uses: a message where one can
      // reach the session, a restart (pin corrected) where it cannot. Two or
      // more rows go out in stages behind a probe (continueLimitParks).
      const res = await continueLimitParks(ctx, args.user_id, { blocked: resumable, online, primary, now, deviceId: args.device_id });
      if (res.probe) state = { ...state, limit_probe: res.probe, throttle_check_at: res.throttle_check_at };
      await recordContinue(resumable, res);
      await recordAction("continue", [AUTO_SWITCH_CONTINUE_KEY], await bookFollowUp(codexLimit.length), buildDecision("continue", activeProfile));
      await releaseWorkers();
      return {
        acted: "continue",
        conversations: res.probe ? 1 : resumable.length,
        staged: res.probe ? resumable.length - 1 : 0,
        restarted: res.restarted,
      };
    }

    if (decision.action === "switch") {
      const switched = targets;
      const targetProfile = activeProfiles.find((p) => p.name === decision.profile);
      const outgoingProfile = activeProfiles.find((p) => p.email && p.email === activeEmail);
      const res = await insertSwitchCommands(ctx, args.user_id, {
        profile: decision.profile,
        blocked: switched,
        online,
        primary,
        continueBlocked: true,
        now,
      });
      await turns.record(ctx, listed.blocked, switched, res, targetProfile);
      await recordAction(
        `switch:${decision.profile}`,
        [...(outgoingProfile ? [outgoingProfile.name] : []), decision.profile],
        await bookFollowUp(codexLimit.length),
        buildDecision("switch", targetProfile),
      );
      await releaseWorkers();
      console.log(
        `autoSwitchCheck: switching to "${decision.profile}" for ${claudeLimit.length} limit-parked + ${authSwitch.length} auth-parked conversation(s)`,
      );
      return { acted: "switch", profile: decision.profile, conversations: switched.length };
    }

    if (decision.action === "redeem_reset_credit") {
      // Unreachable: the Claude decision is taken without a resetCredit, because
      // a Codex credit clears a Codex account's windows and cannot un-park a
      // Claude session. Named rather than cast away, so a future caller that
      // starts passing one fails loudly instead of quietly redeeming a credit
      // on behalf of the wrong provider.
      throw new Error("autoSwitchCheck: a reset-credit redeem reached the Claude pass");
    }

    // Ask-first: the active account cannot self-heal (we reached the switch
    // path with switching turned off), so instead of moving the machine we
    // RECOMMEND the freshest saved account and leave the sessions parked for
    // the human to approve from the park card. The proposal is re-recorded on
    // each pass so its target and reason stay current as the meters move; the
    // human approves through the same requestAccountSwitch the manual button
    // calls, so the ask path and the manual path are one codepath.
    if (askFirst) {
      const best = rankForMachine(fallbackProfiles(activeProfiles, activeEmail, now, fleetModelIds), choice, now)[0];
      if (best) {
        const proposal = buildDecision("propose", best);
        const already =
          state.last_decision?.kind === "propose" &&
          state.last_decision.target_email === best.email &&
          state.last_decision.parked_count === proposal.parked_count &&
          state.last_decision.from_email === proposal.from_email &&
          state.last_decision.pegged_window === proposal.pegged_window &&
          Math.round(state.last_decision.target_percent ?? -1) === Math.round(proposal.target_percent ?? -1);
        // Only touch the row when the recommendation actually changed, so a
        // re-check that lands on the same proposal does not churn the state.
        if (!already) {
          await ctx.db.patch(primary._id, {
            cc_auto_switch_state: { ...state, last_decision: proposal },
          });
        }
        // A NEW ask reaches the person's phone and desktop, not only the
        // banner: sessions are parked until someone answers, so an ask nobody
        // sees is the same as no ask. Only when the recommended account
        // changes — a growing park count does not re-notify.
        const newAsk =
          state.last_decision?.kind !== "propose" || state.last_decision.target_email !== best.email;
        const anchor = [...claudeLimit].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0];
        if (newAsk && anchor) await notifySwitchAsk(ctx, args.user_id, primary.device_id, anchor, best.name, proposal);
        // The active window's reset can be hours away. Meters move sooner: the
        // named account pegs, a fuller one appears. Look again within a few
        // minutes so the stored ask matches the bars the person is reading.
        const retryAt = Math.min(withCodexRetry(decision.retry_at), now + 3 * AUTO_SWITCH_PROBE_RETRY_MS);
        if (!state.next_check_at || state.next_check_at <= now || retryAt < state.next_check_at) {
          await ctx.scheduler.runAt(retryAt, internal.accountSwitch.autoSwitchCheck, again);
        }
        console.log(
          `autoSwitchCheck: ask-first — recommending "${best.name}" for ${claudeLimit.length} limit-parked conversation(s), awaiting approval`,
        );
        return { acted: "proposed", profile: best.name, conversations: claudeLimit.length };
      }
      // No saved account has room either — fall through to the exhausted path,
      // which is the honest state and does not stamp "spent" (allowSwitch off).
    }

    // Every account is spent. Mark it for the UI and wake up at the earliest
    // limit reset the decision found. Dedupe self-scheduling: only book a
    // wake-up if none is pending or ours lands earlier (a window reset we just
    // learned about). Continue-only mode never looked at the other accounts,
    // so it must not stamp "every account is spent" — it is merely waiting
    // for the active window to reset.
    const nextState = {
      ...state,
      exhausted_at: allowSwitch ? state.exhausted_at ?? now : state.exhausted_at,
      next_check_at: state.next_check_at,
    };
    const exhaustedRetryAt = withCodexRetry(decision.retry_at);
    if (
      !state.next_check_at ||
      state.next_check_at <= now ||
      exhaustedRetryAt < state.next_check_at
    ) {
      await ctx.scheduler.runAt(exhaustedRetryAt, internal.accountSwitch.autoSwitchCheck, again);
      nextState.next_check_at = exhaustedRetryAt;
    }
    await ctx.db.patch(primary._id, { cc_auto_switch_state: nextState });
    return { acted: "exhausted", next_check_at: nextState.next_check_at };
  },
});


// The pin a daemon sources when it resumes a conversation. The daemon used
// to read the row's `cc_account` raw, so a session parked on a limit while
// pinned to a spent account re-sourced that account's token on every resume
// — a hand-typed "continue" restarted it straight back into the same banner,
// and only the banner's revive button knew to rewrite the pin. Every resume
// of a parked session is that same continue, so the rule (resumePinFor)
// runs here, at the one read the daemon makes before it launches, and the
// row is corrected in the same step so later resumes agree.
export const pinForResume = mutation({
  args: {
    conversation_id: v.id("conversations"),
    device_id: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ cc_account: string | null; cc_account_auto: boolean } | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return null;
    if (!(await canOwnerOrTeamAccess(ctx, userId, conv))) return null;
    if (String(conv.user_id) !== String(userId)) return { cc_account: null, cc_account_auto: false }; // the pin may name a pooled copy: only the runner is told
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    // A provider profile session has its own credentials, so no Claude account applies to it.
    const pin = conv.claude_profile ? undefined : resumePinFor(conv, device ?? undefined, Date.now());
    const rewritten = (conv.cc_account ?? undefined) !== pin;
    if (rewritten) {
      await ctx.db.patch(conv._id, repin(conv, pin));
      console.log(
        `pinForResume: ${conv._id} parked (${conv.pending_api_error_kind}) on pin "${conv.cc_account}" — resuming under ${pin ? `"${pin}"` : "the keychain login"}`,
      );
    }
    // A pin the machine chose (or one this answer rewrote) yields to an account
    // with room when its own is spent; a person's --account does not.
    return { cc_account: pin ?? null, cc_account_auto: rewritten || conv.cc_account_auto === true };
  },
});

/**
 * The Codex account a pane launched under, reported by the daemon that launched
 * it (ct-49528).
 *
 * Codex reads ~/.codex/auth.json once and holds that grant for the process's
 * life, so nothing about a running session says which account it is spending —
 * only the daemon that started it knows, and only at that moment. The row is
 * the durable copy: it outlives the pane, the daemon and the machine's next
 * `codex login`, which is what lets the web name the stale panes.
 *
 * `codex_account` is optional so a daemon that predates this call keeps
 * validating; an absent value clears the record rather than asserting an
 * account we could not name.
 */
export const recordCodexAccount = mutation({
  args: {
    conversation_id: v.id("conversations"),
    codex_account: v.optional(v.string()),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) return null;
    if ((conv.codex_account ?? undefined) !== args.codex_account) {
      await ctx.db.patch(conv._id, { codex_account: args.codex_account });
    }
    return { codex_account: args.codex_account ?? null };
  },
});

// A pane that stopped reporting for this long is not part of the live fleet any
// more, and a dead pane cannot be stale. Deliberately generous: the cost of
// naming a session that just died is one restart button nobody presses, while
// missing a live one leaves it burning the wrong account's window.
const CODEX_PANE_LIVE_MS = 10 * 60 * 1000;

/**
 * The live Codex sessions whose process is still running an account the machine
 * has since moved off — the "restart to move this session" prompt's whole input.
 *
 * Scoped to the live fleet (managed_sessions, one row per running pane) rather
 * than to every conversation ever: a restart can only be offered for a process
 * that exists, and the fleet is small where the conversation history is not.
 */
export const listStaleCodexSessions = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const now = Date.now();
    const devices = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();
    const deviceById = new Map(devices.map((d) => [d.device_id, d]));
    const live = await ctx.db
      .query("managed_sessions")
      .withIndex("by_user_heartbeat", (q: any) =>
        q.eq("user_id", userId).gt("last_heartbeat", now - CODEX_PANE_LIVE_MS),
      )
      .collect();
    const out: Array<{
      conversation_id: Id<"conversations">;
      session_id: string;
      title?: string;
      device_id?: string;
      codex_account: string;
      active_account?: string;
    }> = [];
    const seen = new Set<string>();
    for (const session of live) {
      if (!session.conversation_id || seen.has(session.conversation_id)) continue;
      const conv = await ctx.db.get(session.conversation_id);
      if (!conv || !conv.codex_account || String(conv.user_id) !== String(userId)) continue; // the account a session runs on is its own person's to read
      const device = conv.owner_device_id ? deviceById.get(conv.owner_device_id) : undefined;
      if (!codexAccountNeedsRestart(conv, device)) continue;
      seen.add(session.conversation_id);
      out.push({
        conversation_id: conv._id,
        session_id: session.session_id,
        title: conv.title,
        device_id: conv.owner_device_id,
        codex_account: conv.codex_account,
        active_account: activeCodexProfile(device),
      });
    }
    return out;
  },
});

// Hourly hygiene: clear pending_api_error once it's past the revive window —
// the banner/badge then always means "current incident", and abandoned
// workers stop accumulating as phantom blocked sessions. The conversation's
// message history still holds the banner turn for rendering; only the
// denormalized flag is reset. Each run reads one page and books the next.
export const sweepStaleApiErrorFlags = internalMutation({
  args: { cursor: v.optional(v.string()) },
  handler: async (ctx, args) => {
    // Every flagged row, oldest touch first: the age that matters is when the
    // block landed, and a re-synced row carries an old block on a fresh
    // updated_at, so the index range cannot cut on it. It goes through all of
    // them: the rows of machines kept for their records stay flagged and are
    // the oldest, so a sweep that stopped after one page could read only those.
    const now = Date.now();
    const flagged = await ctx.db
      .query("conversations")
      .withIndex("by_pending_api_error", (q) => q.eq("pending_api_error", true))
      .paginate({ cursor: args.cursor ?? null, numItems: 500 });
    let swept = 0;
    for (const conv of flagged.page) {
      if (!shouldSweepStaleFlag(conv, now)) continue;
      await ctx.db.patch(conv._id, {
        pending_api_error: false,
        pending_api_error_kind: undefined,
        pending_api_error_at: undefined,
        limit_resets: undefined,
        session_limit: undefined,
      });
      swept++;
    }
    if (!flagged.isDone) await ctx.scheduler.runAfter(0, internal.accountSwitch.sweepStaleApiErrorFlags, { cursor: flagged.continueCursor });
    if (swept > 0) console.log(`sweepStaleApiErrorFlags: cleared ${swept} stale flag(s)`);
    return { swept };
  },
});

// Backfill for classifier upgrades: when a new banner form is added to
// apiErrorBanner.ts (e.g. "Login expired · Please run /login"), sessions
// already parked on that banner were never stamped — the flag is written at
// message-insert time. Re-classify the newest message of each recent
// conversation and stamp the ones the upgraded classifier now recognizes, so
// they join the blocked set (badge + banner + revive) without waiting for a
// fresh banner. Run via:
//   packages/convex/run.sh accountSwitch:restampApiErrorFlags '{"user_id":"..."}'
export const restampApiErrorFlags = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args) => {
    const since = Date.now() - BLOCKED_WINDOW_MS;
    const recent = await ctx.db
      .query("conversations")
      .withIndex("by_user_updated", (q) => q.eq("user_id", args.user_id).gt("updated_at", since))
      .order("desc")
      .take(1000);
    let stamped = 0;
    for (const conv of recent) {
      const restamp = await decideRestamp(ctx, conv);
      if (!restamp) continue;
      await ctx.db.patch(conv._id, { pending_api_error: true, pending_api_error_kind: restamp.kind, pending_api_error_at: restamp.at });
      stamped++;
    }
    if (stamped > 0) console.log(`restampApiErrorFlags: stamped ${stamped} conversation(s)`);
    return { scanned: recent.length, stamped };
  },
});

// The stamp a conversation SHOULD carry, read off its transcript tail with the
// current classifier — or null to leave it alone. One rule for every backfill,
// so two scans can never disagree about what a row means.
//
// Already-flagged rows are re-judged too: a kind split (e.g. statusless
// connection drops moving out of "error") leaves them stamped with the old
// kind, outside the blocked set, until re-classified here.
//
// Newest banner-or-turn, not newest row: Claude Code writes a system notice
// ("Remote Control disconnected") after a banner, and that notice must not
// hide the banner behind it. A real turn at the tail means the session moved
// on under its own power, so there is nothing to re-stamp.
async function decideRestamp(
  ctx: { db: any },
  conv: Pick<Doc<"conversations">, "_id"> & Partial<Doc<"conversations">>,
): Promise<{ kind: string; at: number } | null> {
  const tail: Doc<"messages">[] = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
    .order("desc")
    .take(8);
  const newest = newestSignificantMessage(tail);
  if (!newest || !isBannerTurn(newest)) return null;
  const kind = classifyApiErrorBanner(newest.content);
  if (!kind) return null;
  // Idempotent: an already-correct stamp is not a change.
  if (conv.pending_api_error === true && conv.pending_api_error_kind === kind && conv.pending_api_error_at != null) return null;
  return { kind, at: newest.timestamp };
}

// A workflow station whose park flag was cleared (a Dismiss) while its transcript still ends on the banner: its run
// waits on the park, and no revive selects a row without the flag. The runner asks for the flag back
// (/cli/accounts/restamp-park), and the restamp wakes recovery as a fresh park would. Returns the park kind, or null.
export const restampStationPark = mutation({
  args: { api_token: v.optional(v.string()), conversation_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    const convId = ctx.db.normalizeId("conversations", args.conversation_id);
    const conv = convId ? await ctx.db.get(convId) : null;
    if (!conv || conv.user_id.toString() !== userId.toString() || conv.inbox_killed_at || conv.inbox_dismissed_at) return { kind: null };
    if (conv.pending_api_error === true) return { kind: conv.pending_api_error_kind ?? "error" };
    // Only the quota parks the runner waits out: a context or auth park has its own recovery, which a restamp would race.
    const restamp = await decideRestamp(ctx, conv);
    if (!restamp || (restamp.kind !== "limit" && restamp.kind !== "throttle")) return { kind: null };
    await ctx.db.patch(conv._id, { pending_api_error: true, pending_api_error_kind: restamp.kind, pending_api_error_at: restamp.at });
    if (isCurrentBlock({ pending_api_error_at: restamp.at }, Date.now())) await onFreshApiErrorPark(ctx, conv.user_id, restamp.kind, conv._id);
    return { kind: restamp.kind };
  },
});

// How many parked rows one reclassify pass reads. The sibling above scans 1000
// recent conversations in a single transaction and TIMES OUT on production
// ("too many system operations"), which is exactly why the stranded rows were
// still stranded. This pass is bounded instead: a small page of rows that are
// already flagged, plus a cursor the operator feeds back to continue.
const RECLASSIFY_BATCH_DEFAULT = 100;
const RECLASSIFY_BATCH_MAX = 500;

// Re-classify PARKED conversations against the current classifier. Built for
// the codex plan-window parks stamped "error" before ct-49676 taught the
// parser to read codex's structured code: those rows hold only the provider's
// prose, so they never heal on their own and stay invisible to the recovery
// loop for as long as they live (ct-49793).
//
// Three properties the sibling backfill lacks:
//
// - BOUNDED. Walks `by_pending_api_error`, which holds only rows that are
//   actually parked, one capped page per call with a cursor to resume from.
//   Scanning every recent conversation is what made restampApiErrorFlags
//   unusable on prod.
// - DRY RUN BY DEFAULT. Reports what it would change and writes nothing
//   unless the caller passes dry_run: false. A wrong "limit" stamp feeds the
//   recovery loop, so the safe mode is the one you get by accident.
// - LEAVES SETTLED ROWS ALONE. A conversation a human already continued has a
//   real turn at its tail (decideRestamp returns null); one they killed or
//   completed is skipped outright. Re-parking either would resurrect work the
//   human deliberately put down.
//
// Run via:
//   packages/convex/run.sh accountSwitch:reclassifyParkedApiErrorFlags '{}'
//   packages/convex/run.sh accountSwitch:reclassifyParkedApiErrorFlags '{"dry_run":false}'
export const reclassifyParkedApiErrorFlags = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    batch: v.optional(v.number()),
    dry_run: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dry_run !== false;
    const batch = Math.min(Math.max(Math.trunc(args.batch ?? RECLASSIFY_BATCH_DEFAULT), 1), RECLASSIFY_BATCH_MAX);
    const page = await ctx.db
      .query("conversations")
      .withIndex("by_pending_api_error", (q) => q.eq("pending_api_error", true))
      .order("desc")
      .paginate({ cursor: args.cursor ?? null, numItems: batch });

    const changes: { id: string; title?: string; agent_type?: string; from: string | null; to: string }[] = [];
    let skippedSettled = 0;
    for (const conv of page.page) {
      // A killed or completed row is the human saying they are done with it.
      if (conv.status !== "active" || conv.inbox_killed_at != null || isClosedSession(conv)) {
        skippedSettled++;
        continue;
      }
      const restamp = await decideRestamp(ctx, conv);
      if (!restamp) continue;
      changes.push({
        id: conv._id,
        title: conv.title,
        agent_type: conv.agent_type,
        from: conv.pending_api_error_kind ?? null,
        to: restamp.kind,
      });
      if (!dryRun) {
        await ctx.db.patch(conv._id, {
          pending_api_error: true,
          pending_api_error_kind: restamp.kind,
          pending_api_error_at: restamp.at,
        });
      }
    }
    console.log(
      `reclassifyParkedApiErrorFlags: ${dryRun ? "would change" : "changed"} ${changes.length} of ${page.page.length} parked row(s), ${skippedSettled} settled`,
    );
    return {
      dry_run: dryRun,
      scanned: page.page.length,
      changed: changes.length,
      skipped_settled: skippedSettled,
      changes,
      is_done: page.isDone,
      cursor: page.continueCursor,
    };
  },
});


// The web switcher's data: per device, the active account and saved profile
// names the daemon reported on its heartbeat. Online devices are the live set;
// a recently-seen offline PRIMARY is included too (marked `online: false`) so
// the auto-switch flag — a server-side setting the daemon never executes the
// toggling of — stays reachable while the daemon restarts or is down.
const OFFLINE_PRIMARY_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export const listAccountProfiles = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const now = Date.now();
    const user = await ctx.db.get(userId);
    const ownDevices = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();
    const devices = ownDevices.map((d) => withPersonRecovery(d, user));
    const primary = primaryOnlineDevice(devices.filter(d => isDeviceOnline(d, now)));
    // Old daemons report only the machine-wide codex_usage snapshot; shape it
    // as a single-profile inventory so the web renders one code path. The
    // legacy field names match the new usage shape except plan_type, which
    // lives at the profile level (subscription) in the inventory.
    const legacyCodexAccounts = (
      cu: any,
    ):
      | { active_email?: string; active_expires_at?: number; profiles: Array<{ name: string; email?: string; subscription?: string; usage?: any }> }
      | undefined => {
      if (!cu || typeof cu !== "object") return undefined;
      const { plan_type, ...usage } = cu;
      return {
        profiles: [
          {
            name: "codex",
            ...(typeof plan_type === "string" ? { subscription: plan_type } : {}),
            usage,
          },
        ],
      };
    };
    const shown = devices.filter(
      (d) =>
        (isDeviceOnline(d, now) && (d.cc_accounts || d.codex_accounts || d.codex_usage)) ||
        (!d.is_remote && !!d.cc_accounts && now - d.last_seen < OFFLINE_PRIMARY_GRACE_MS),
    );
    // A pool copy shows its holder's meter (poolUsageOverlay), the one home.
    const profilesOf = new Map<string, any[]>();
    // One set of pool reads for every machine shown: they overlay the same
    // shares, holders and teammates.
    const caps = await spendCapsOf(ctx, userId, now);
    const reads = new PoolReads(ctx);
    reads.knowDevices(userId, ownDevices);
    const masks = await poolMasks(ctx, userId);
    const online = shown.filter((d) => isDeviceOnline(d, now));
    for (const d of shown) {
      // Screens name the account a machine moves to next, ranked again as the meters move (switchTargets).
      const choice = await accountChoice(ctx, d, online, now, ownDevices);
      profilesOf.set(d.device_id, (await poolUsageOverlay(ctx, userId, d.cc_accounts?.profiles ?? [], caps, reads)).map((p) => ({
        ...masks.profile(p, d.device_id),
        ...placementOf(p, choice),
        ...(lineHostsRefuse(p.email) ? { line_refused: true } : {}),
      })));
    }
    return {
      devices: shown
        .map((d) => ({
          device_id: d.device_id,
          label: d.label,
          is_remote: d.is_remote === true,
          // A line host draws only the accounts opened to it, and refuses some.
          line_host: hostsLineWork(d),
          online: isDeviceOnline(d, now),
          active_email: masks.email(d.cc_accounts?.active_email),
          // The account its sessions run on, which the keychain login need not be.
          fleet_email: masks.email(fleetAccount(d.cc_accounts, now).email),
          // When the current login took over: a session whose last call predates
          // it restarts on a cache that belongs to another account.
          active_since: d.cc_accounts?.active_since,
          // The profile sessions launch on when a token switch moved the fleet
          // off the keychain login (fleetAccount); absent = the login.
          launch_profile: masks.name(fleetAccount(d.cc_accounts, now).profile, d.device_id),
          fleet_store: d.cc_accounts?.fleet_store,
          waiting_for_restart: d.cc_accounts?.waiting_for_restart,
          // When the machine last said so. A dead machine writes nothing to run
          // this query again, so the client ages the queue by its own clock.
          // Sent only beside a queue, so an idle machine's beat changes nothing.
          waiting_seen_at: d.cc_accounts?.waiting_for_restart?.length ? d.last_seen : undefined,
          login_flow: masks.flow(d.cc_login_flow, d.device_id),
          session_tokens: true,
          mint_flow: masks.flow(d.cc_mint_flow, d.device_id),
          provider_key_pubkey: d.provider_key_pubkey,
          profiles: profilesOf.get(d.device_id) ?? [],
          codex_accounts: d.codex_accounts ?? legacyCodexAccounts(d.codex_usage),
          codex_switchable: d.device_id === primary?.device_id && d.codex_accounts?.can_switch === true,
          codex_proposal: d.cc_auto_switch_state?.codex_proposal,
          auto_switch: d.cc_auto_switch === true,
          auto_continue: isAutoContinueEnabled(d),
          ask_first: d.cc_recovery_ask === true,
          auto_switch_state: d.cc_auto_switch_state
            ? {
                last_action_at: d.cc_auto_switch_state.last_action_at,
                last_action: masks.text(d.cc_auto_switch_state.last_action),
                exhausted_at: d.cc_auto_switch_state.exhausted_at,
                // Why the account moved (or should move) — the park card and
                // the settings page read this instead of guessing from the
                // action string.
                last_decision: masks.decision(d.cc_auto_switch_state.last_decision, d.device_id),
                codex_decision: masks.decision(d.cc_auto_switch_state.codex_decision, d.device_id),
              }
            : undefined,
        })),
    };
  },
});
