"use client";

import { useState } from "react";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { AlertTriangle, ChevronRight, ShieldAlert, X } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { actedBlockedConversations, blockedHeadlineCause, runsOwnFleet, skippedBlockedWorkers } from "@codecast/convex/convex/ccAccountsShared";
import { contextShareOf, formatShare, formatTokens, restartPlan, restartReloadsContext } from "@codecast/convex/convex/wakeCost";
import { contextWindowTokens, formatCountdown, pendingProposal, restartShareOfRemaining, type MachineWait } from "@codecast/shared/contracts";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useT } from "../hooks/useI18n";
import { localDeviceIdOf } from "../hooks/useLocalDeviceId";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { useAccountPool, useSyncAccountPool } from "../hooks/useSyncAccountPool";
import { blockedLanes, restartBatches, type BlockedLane, type LaneAccount } from "../lib/blockedLanes";
import { reviveBlockedSessions, unlanedGroupLabel } from "../lib/blockedRevive";
import { cleanTitle } from "../lib/conversationProcessor";
import type { Device } from "../lib/deviceRow";
import { machineWaitReason, machineWaitStatusLabel, machineWaitsShouldAutoOpen } from "../lib/machineWait";
import { latestSessionCommand, switchPending } from "../lib/sessionCommands";
import { settingsDataKey } from "../lib/settingsData";
import { compactAge } from "../lib/threadState";
import { getProjectName, useInboxStore, type InboxSession } from "../store/inboxStore";
import { AuthErrorBadge } from "./AuthErrorBadge";
import { BlockedLaneRow } from "./BlockedLaneRow";
import { BlockedProposalCallout } from "./BlockedProposalCallout";
import { DeviceIcon, deviceDisplayName, rosterDeviceOf } from "./DeviceBadge";
import { SignInCta } from "./SignInCta";
import { CalmCheckbox, StuckMachineLaneRow } from "./StuckMachineLaneRow";
import { Button } from "./ui/button";

// When several sessions are parked on an API-error banner at once (the classic
// "the whole fleet hit the Max usage limit together"), or waiting on an offline,
// overloaded, or stalled machine, surface ONE fleet-level action instead of N
// per-card errors. For account blocks, one mutation (requestAccountSwitch; see
// convex/accountSwitch.ts) decides per session whether a message reaches it or
// it must be killed and resumed first (signed out, or pinned to another
// account's setup-token). Account switching itself lives in
// settings/auto-switch, not in this banner. Own component so its account query
// stays out of the hot panel render.
/** Feeds the account pool while a blocked lane waits: only then does the banner read it. */
function AccountPoolFeeder() {
  useSyncAccountPool();
  return null;
}

type AccountProfiles = FunctionReturnType<typeof api.accountSwitch.listAccountProfiles>;
/** The account rows every window already holds (useSyncSettings feeds them). */
const accountProfilesOf = (st: ReturnType<typeof useInboxStore.getState>) =>
  st.settingsData[settingsDataKey("accountProfiles", st.currentUser?._id) ?? ""]?.value as AccountProfiles | undefined;

const FALLBACK_WAIT_DEVICE: Pick<Device, "platform" | "is_remote"> = { platform: "darwin", is_remote: false };

/** Unified inbox banner for sessions blocked on account limits/login/errors AND
 *  sessions waiting on offline, overloaded, or stalled machines. Snoozes for
 *  24h cross-device via separate keys (`blocked_sessions_banner` for account
 *  blocks, `machine_waits_banner` for stuck machines) so snoozing a stuck
 *  machine never hides a fresh account outage; the rail header pill brings the
 *  banner back anytime. */
export function BlockedSessionsBanner({
  blocked,
  waits = [],
  onOpen,
  forced,
  onClearForced,
  fresh,
}: {
  blocked: InboxSession[];
  waits?: MachineWait<InboxSession>[];
  onOpen?: (session: InboxSession) => void;
  // The header's blocked-pill is the PERMANENT trigger for this banner: it
  // force-shows it past the snooze and the 2-session floor, so the actions are
  // always reachable while any session is blocked or waiting.
  forced?: boolean;
  onClearForced?: () => void;
  // A live 0→N transition of account blocks or stuck-machine waits (not a
  // page-load hydration): replay the entrance with the attention glow.
  fresh?: boolean;
}) {
  const t = useT();
  // Opens expanded when workers are all that is blocked: they start unticked,
  // so the rows are the only place anything can be continued.
  const workersOnlyBlocked =
    actedBlockedConversations(blocked, false).length === 0 && skippedBlockedWorkers(blocked, false).length > 0;
  const [expanded, setExpanded] = useState(workersOnlyBlocked);
  const [laneOpen, setLaneOpen] = useState<Record<string, boolean>>({});
  // Which account each lane continues on: "" = what the machine is signed into
  // now, unset = the account the machine PROPOSED when asking, else the current one.
  const [onAccount, setOnAccount] = useState<Record<string, string>>({});
  // The newest account switch in flight from any surface: a fleet revive and
  // a machine switch would fight over the same credential, so it holds both.
  const switchRow = useInboxStore((st) => latestSessionCommand(st.sessionCommands, (r) => r.kind === "switch"));
  // Which sessions the continue restarts. null = defaultPick; the first tick
  // or untick makes it an explicit set.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  // Reset account-block choices whenever a new account outage starts (0→N),
  // without remounting the banner when only a machine wait begins.
  const hasBlockedNow = blocked.length > 0;
  const [prevHadBlocked, setPrevHadBlocked] = useState(hasBlockedNow);
  if (hasBlockedNow !== prevHadBlocked) {
    setPrevHadBlocked(hasBlockedNow);
    if (hasBlockedNow) {
      setPicked(null);
      setOnAccount({});
      setExpanded(workersOnlyBlocked);
      setLaneOpen((m) =>
        Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith("acct:") && k !== "unlaned")),
      );
    }
  }
  // Usage readings move these rows, so a banner with no account blocks leaves them alone.
  const accountData = useInboxStore((st) => (blocked.length > 0 ? accountProfilesOf(st) : undefined));
  const machineRoster = useInboxStore((st) => st.machineRoster as Device[]);
  const acknowledgeMutation = useMutation(api.accountSwitch.acknowledgeBlocked);
  // Snooze is durable and cross-device (24h) — a banner that resurrects on
  // every reload isn't dismissible. Account blocks and machine waits use
  // separate stamps so snoozing a stuck machine never hides a new limit/login
  // outage. Permanent removal of account blocks is per-session: acknowledge
  // clears the flag itself.
  const clientStateInitialized = useInboxStore((st) => st.clientStateInitialized);
  const accountSnoozedTs = useInboxStore((st) => st.clientState.dismissed?.blocked_sessions_banner ?? 0);
  const waitSnoozedTs = useInboxStore((st) => st.clientState.dismissed?.machine_waits_banner ?? 0);
  const updateDismissed = useInboxStore((st) => st.updateClientDismissed);
  // Which of your accounts are narrowed off which machines: a lane that waits
  // names the one that would end the wait (AccountPoolFeeder feeds it).
  const accountPool = useAccountPool();
  // The window probes once (LocalDeviceProbe); the banner reads that answer.
  const localDeviceId = useInboxStore(localDeviceIdOf);
  // How many tokens one percent of a usage window is worth, fitted across the
  // fleet (convex/usageCalibration.ts). Enrichment via useQueryNoThrow: without
  // it the banner still names the tokens, just not the share of the window left.
  const calibration = useQueryNoThrow(api.usageCalibration.get, {}).data ?? null;
  // Ticking clock for the "Xm" ages — a static Date.now() would freeze them at
  // whatever the last unrelated re-render happened to read.
  const now = useCoarseNow(30_000);
  const busy = switchPending(switchRow, now);

  const hasBlocked = blocked.length > 0;
  const hasWaits = waits.length > 0;
  const accountSnoozed = accountSnoozedTs > 0 && now - accountSnoozedTs < 24 * 60 * 60 * 1000;
  // A switch the machine recommended and is waiting on. Asking is the whole
  // point of that mode, so the ask shows the banner even for one parked
  // session, and a proposal raised after the last account snooze breaks through
  // it. Live ranking, not the stored sentence: a proposal freezes the percent
  // it saw, and that line would still name a spent account after meters moved.
  const proposal = hasBlocked ? pendingProposal(accountData?.devices, now) : null;
  const askPending = !!proposal && proposal.at > accountSnoozedTs;
  if (!clientStateInitialized || (!hasBlocked && !hasWaits)) return null;
  const accountAutoOpen = hasBlocked && (askPending || (blocked.length >= 2 && !accountSnoozed));
  const waitAutoOpen = hasWaits && machineWaitsShouldAutoOpen(waits, waitSnoozedTs, now);
  if (!forced && !accountAutoOpen && !waitAutoOpen) return null;

  // Subagent workers default OUT of the acted set: their parent has usually
  // moved on, so reviving them spends the fresh account on work nobody is
  // waiting for. Same predicate the server selection uses, so the counts on
  // the buttons are exactly what the mutations will touch. Leaving them out is
  // a decision, not a deferral: a whole-incident revive DISMISSES the skipped
  // workers in the same gesture (server: dismissSkippedWorkers).
  const subagents = skippedBlockedWorkers(blocked, false);
  const subagentIds = new Set(subagents.map((sess) => sess._id));
  const safetyBlocked = blocked.filter((sess) => sess.pending_api_error_kind === "safety");
  const safetyCount = safetyBlocked.length;
  // Full context windows: a "continue" cannot reach them, only /compact or
  // /clear can. They are ticked and restarted by the same button as the rest;
  // for these rows the restart is a /compact, so the banner never asks for a
  // second decision.
  const isContextFull = (sess: InboxSession) => sess.pending_api_error_kind === "context";
  const contextBlocked = blocked.filter((sess) => isContextFull(sess) && !runsInParentProcess(sess));
  // Workers are drawn in their machine rows but start unticked, and join the
  // acted set only when a person ticks one — never because they are all that
  // is blocked. Continuing an in-process worker cannot reach it; it resumes a
  // standalone copy that reruns its brief for nobody (the 2026-08-20 fleet: 53
  // copies running stale briefs in the shared checkout).
  const revivable = actedBlockedConversations(blocked, true);
  const defaultPick = new Set([
    ...revivable.filter((sess) => !subagentIds.has(sess._id)).map((sess) => sess._id),
    ...contextBlocked.map((sess) => sess._id),
  ]);
  const includeSubs = [...(picked ?? defaultPick)].some((id) => subagentIds.has(id));
  // The server's own rule (skippedBlockedWorkers): even with workers ticked,
  // an in-process worker whose parent this revive continues is dismissed.
  const skippedWorkers = skippedBlockedWorkers(blocked, includeSubs);
  const acted = actedBlockedConversations(blocked, includeSubs);
  const authCount = acted.filter((sess) => sess.pending_api_error_kind === "auth").length;
  const connCount = acted.filter((sess) => sess.pending_api_error_kind === "connection").length;
  const fatalCount = acted.filter((sess) => sess.pending_api_error_kind === "fatal").length;
  const throttleCount = acted.filter((sess) => sess.pending_api_error_kind === "throttle").length;
  const limitCount = acted.length - authCount - connCount - fatalCount - throttleCount;
  // Named over the WHOLE blocked set (what the headline counts), never the
  // acted set — same definition the blocked notification's title uses.
  const headlineOn = blockedHeadlineCause(blocked);
  // When a session's block landed: the banner message's own timestamp, with
  // updated_at standing in for rows flagged before the field existed.
  const blockAt = (sess: InboxSession) => sess.pending_api_error_at ?? sess.updated_at ?? 0;
  const latestBlockAt = blocked.reduce((max, sess) => Math.max(max, blockAt(sess)), 0);
  // Newest-flagged first — the same order the revive acts on (fresh casualties on top).
  const blockedSorted = [...blocked].sort((a, b) => blockAt(b) - blockAt(a));

  // A worker row is ticked like any other. The first ticked worker brings the
  // workers into the acted set, and unticking the last one leaves them out
  // again, where a whole-incident continue dismisses them.
  const togglePick = (id: string) => {
    const next = new Set(chosenIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const togglePickAll = (ids: string[]) => {
    const next = new Set(chosenIds);
    const all = ids.every((id) => next.has(id));
    for (const id of ids) {
      if (all) next.delete(id);
      else next.add(id);
    }
    setPicked(next);
  };
  const pickAllRow = (rows: InboxSession[]) => {
    const ids = rows.filter((sess) => pickableIds.has(sess._id)).map((sess) => sess._id);
    if (ids.length < 2) return null;
    const ticked = ids.filter((id) => chosenIds.has(id)).length;
    return (
      <div className="px-1 py-1 text-mark text-sol-text-dim">
        <CalmCheckbox
          checked={ticked === ids.length}
          indeterminate={ticked > 0 && ticked < ids.length}
          disabled={busy}
          onChange={() => togglePickAll(ids)}
          ariaLabel={t("Include every session in the restart")}
          className="w-full hover:text-sol-text"
        >
          <span className="tabular-nums">{ticked} of {ids.length}</span>
        </CalmCheckbox>
      </div>
    );
  };
  // Rows show their cause only when the causes differ; otherwise the headline says it.
  const mixedCauses = new Set(blocked.map((sess) => sess.pending_api_error_kind)).size > 1;

  // The online primary (non-remote) machine, whose keychain holds the login a
  // remote runs a pushed copy of: such a remote can never sign in itself.
  const loginDevice = (accountData?.devices ?? []).find((d) => d.online && !d.is_remote);
  const devices = accountData?.devices ?? [];
  const deviceById = new Map(devices.map((d) => [d.device_id, d]));
  // A remote on a pushed copy of the primary's login is revived through the
  // primary; a cloud host on its own fleet store (the line pool) runs and is
  // judged on its own accounts, the routing insertSwitchCommands applies.
  const executorFor = (sess: { owner_device_id?: string | null }) => {
    const owner = sess.owner_device_id ? deviceById.get(sess.owner_device_id) : undefined;
    return owner && owner.online && (!owner.is_remote || runsOwnFleet({ is_remote: true, cc_accounts: owner })) ? owner : loginDevice;
  };
  // Accounts belong to machines, so the banner answers per group of machines
  // that hold the same ones (lib/blockedLanes): a laptop can switch while the
  // line hosts wait for their own pool to reset.
  const lanes = blockedLanes({ sessions: revivable, executorFor: (sess) => executorFor(sess as InboxSession), pool: accountPool, now });
  const laneOf = new Map(lanes.flatMap((lane) => lane.sessionIds.map((id) => [id, lane] as const)));
  // The sign-in goes to the machine the stopped sessions run on, and only when no account it holds can take them.
  const signInLane = lanes.find((lane) => lane.signInOn);
  const signInDevice = signInLane?.signInOn && deviceById.get(signInLane.signInOn.device_id);
  const signInIds = acted.filter((sess) => sess.pending_api_error_kind === "auth" && laneOf.get(sess._id) === signInLane).map((sess) => sess._id);
  // The person's machine: every lane recovers under its mode (hostRecovery.recoveryFleet).
  const recoveryDevice = devices.find((d) => !d.is_remote);
  // The proposal belongs to the lane whose machines hold the account it names.
  const proposalKey = proposal?.target_email ? `email:${proposal.target_email}` : null;
  const proposedLane = proposalKey ? lanes.find((lane) => lane.accounts.some((a) => a.key === proposalKey)) : undefined;
  // Which account a lane continues on: "" = what its machines run now. Unset,
  // it is the proposal in its lane, else the account with the most room every
  // machine of the lane has when the current one is spent or they disagree.
  const laneTarget = (lane: BlockedLane): LaneAccount | undefined => {
    const fallback = lane.state === "switch" || lane.fleetEmails.length > 1 ? (lane.accounts.find((a) => a.missingOn.length === 0) ?? lane.accounts[0])?.key ?? "" : "";
    const key = onAccount[lane.key] ?? (lane === proposedLane ? proposalKey! : fallback);
    return lane.accounts.find((a) => a.key === key);
  };
  const setLaneAccount = (lane: BlockedLane, key: string) => setOnAccount((m) => ({ ...m, [lane.key]: key }));
  // Only a lane that can continue has anything to restart; a waiting lane's
  // sessions are not offered as ticks that could never act.
  const actionLanes = lanes.filter((lane) => lane.state === "continue" || lane.state === "switch");
  const actionIds = new Set(actionLanes.flatMap((lane) => lane.sessionIds));
  // The lane the cost line prices: the biggest one a continue reaches.
  const leadLane = [...actionLanes].sort((a, b) => b.sessionIds.length - a.sessionIds.length)[0];
  const leadTarget = leadLane ? laneTarget(leadLane) : undefined;
  // The meters that matter are the ones the continue will run against: the
  // picked account when the picker moved, else the account the machines are on.
  const targetUsage = leadTarget?.usage ?? leadLane?.fleetUsage;
  // "What is left" is only meaningful with its horizon: the room refills at the reset.
  const resetsAt = targetUsage?.session?.resets_at;
  const resetsNote = resetsAt && resetsAt > now ? `, which resets in ${formatCountdown(resetsAt - now)}` : "";
  const switchesAccount = (sess: InboxSession) => {
    const lane = laneOf.get(sess._id);
    return !!lane && !!laneTarget(lane);
  };
  // What the restart costs before any new work: each session that comes back
  // on another account or a cold cache reads its whole context again, at
  // twice the input price. A partial pick is a scoped revive: the server acts
  // on exactly these and dismisses nothing, so the unticked rows stay blocked.
  const reloads = (sess: InboxSession) =>
    restartReloadsContext(sess, now, { switchingAccount: switchesAccount(sess), activeSince: executorFor(sess)?.active_since });
  // What the session's model can hold (null when unknown -> show tokens alone).
  const contextWindowOf = (sess: InboxSession) => contextWindowTokens(sess.model, sess.agent_type);
  // The share of the target account's REMAINING 5h window a reload would spend.
  const shareOfRemaining = (contextTokens: number) =>
    restartShareOfRemaining(contextTokens, targetUsage, calibration, now);
  // Everything a button can restart: continue-able lanes plus full contexts to compact.
  const pickable = [...revivable.filter((sess) => actionIds.has(sess._id)), ...contextBlocked];
  const pickableIds = new Set(pickable.map((sess) => sess._id));
  const { chosenIds, chosen, reloadTokens } = restartPlan(pickable, {
    now,
    picked: picked ?? defaultPick,
    switchingAccount: !!leadTarget,
    rowFor: (sess) => sess,
    activeSinceFor: (sess) => executorFor(sess)?.active_since,
  });
  const chosenCompact = chosen.filter(isContextFull);
  const chosenContinue = chosen.filter((sess) => !isContextFull(sess));
  // One lane holding every acted session, all ticked, is the whole incident:
  // its continue may dismiss the skipped workers (which must sit in that same
  // lane). Anything less is a scoped revive that acts on exactly its ids and
  // dismisses nothing.
  const actedLanes = new Set([...acted, ...skippedWorkers].map((sess) => laneOf.get(sess._id)));
  const wholeIncident = actedLanes.size === 1 && chosenContinue.length === acted.length;
  const batches = restartBatches(chosenContinue, laneOf, laneTarget);
  // The headline figure and the words after it: "18% of the 5h window left"
  // when calibrated, "2.1M tokens" when not.
  const remainingShare = shareOfRemaining(reloadTokens);
  const restartTotal =
    remainingShare !== null
      ? remainingShare === Infinity
        ? "more than the window has left"
        : formatShare(remainingShare)
      : formatTokens(reloadTokens);
  const restartTotalSuffix =
    remainingShare !== null
      ? remainingShare === Infinity
        ? ""
        : " of the 5h window left"
      : " tokens";
  // Tooltip explains where the percentage came from: Anthropic reports a window
  // as a percent and never a size, so the rate is fitted from our own traffic.
  const restartCostTip =
    `A session that comes back on another account, or after its prompt cache expired (one hour), reads its whole context again before it does new work${resetsNote ? ` (the window${resetsNote.replace(", which", "")})` : ""}. Untick the ones nobody is waiting for.` +
    (remainingShare !== null
      ? ` The share is an estimate: Anthropic reports a window as a percentage and never as a size, so codecast measures its own traffic against the meters (${calibration?.samples ?? 0} recent readings) to price a reload against what is left.`
      : "");

  const switchTarget = (opt: LaneAccount) => (opt.email ? { email: opt.email } : { profile: opt.name });
  // Explicit snooze stamps only the kind(s) currently auto-opening the banner
  // for 24h and drops the forced-open flag, so snoozing a stuck machine that
  // sits beside one stray safety stop never suppresses a later fleet outage.
  const closeBanner = () => {
    const ts = Date.now();
    if (accountAutoOpen) updateDismissed("blocked_sessions_banner", ts);
    if (waitAutoOpen) updateDismissed("machine_waits_banner", ts);
    onClearForced?.();
  };

  const handleContinue = () => {
    const store = useInboxStore.getState();
    if (chosenCompact.length) {
      for (const sess of chosenCompact) store.sendMessage(sess._id, "/compact");
      store.markBlockedReviveRequested(chosenCompact.map((sess) => sess._id));
    }
    for (const { target, sessions } of batches) {
      void reviveBlockedSessions({
        target: target ? switchTarget(target) : undefined,
        sessions,
        skippedWorkers,
        includeSubagents: includeSubs,
        dismissWorkers: dismissing,
        executorLabelFor: (sess) => executorFor(sess)?.label ?? "",
      });
    }
    if (chosen.length === pickable.length && actionLanes.length === lanes.length && !hasWaits && unlaned.length === 0) onClearForced?.();
  };
  const dismissing = skippedWorkers.length > 0 && chosenContinue.length > 0 && wholeIncident;
  const dismissTitle = dismissing
    ? `; the ${skippedWorkers.length} skipped worker${skippedWorkers.length === 1 ? " is" : "s are"} dismissed from the blocked set, not continued (tick their rows to continue them instead)`
    : "";
  const compactTitle = chosenCompact.length > 0
    ? `${chosenCompact.length === 1 ? "The full session gets" : `The ${chosenCompact.length} full sessions get`} /compact instead (it keeps a summary and continues). `
    : "";
  const continueTitle = compactTitle + batches.map(({ target, sessions }) =>
    t("{count} on {account}", { count: sessions.length, account: target?.email ?? target?.name ?? t("current accounts") })
  ).join(", ") + dismissTitle;

  // The permanent decision: clear the banner flag on these sessions so they
  // leave the blocked set for good (only a NEW banner re-flags them). Local
  // store first — the count drops instantly — then one persisting mutation.
  const handleAcknowledge = async (ids: string[]) => {
    useInboxStore.getState().markBlockedAcknowledged(ids);
    try {
      await acknowledgeMutation({ conversation_ids: ids as any });
    } catch {
      // Optimistic clear stands; next server sync reconciles anything unpersisted.
    }
  };

  // "3 sessions and 19 workers": the headline and each machine count the same way.
  const countLabelOf = (rows: InboxSession[], join = " and ") => {
    const workers = rows.filter(runsInParentProcess).length;
    const plural = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
    return [rows.length - workers > 0 || workers === 0 ? plural(rows.length - workers, "session") : null, workers > 0 ? plural(workers, "worker") : null].filter(Boolean).join(join);
  };
  // Sessions are listed under the machine they run on; one that no machine
  // row holds (a safety stop) is listed on its own below the rows.
  const unlaned = blockedSorted.filter((sess) => !laneOf.has(sess._id));
  const stuckTotal = waits.reduce((sum, w) => sum + w.rows.length, 0);
  const totalLaneCount = lanes.length + waits.length + (unlaned.length > 0 ? 1 : 0);
  const multiLane = totalLaneCount > 1;
  const singleMachineOnly = !hasBlocked && waits.length === 1;
  const singleUnlanedOnly = hasBlocked && !hasWaits && lanes.length === 0 && unlaned.length === 1;
  const isLaneOpen = (key: string) => laneOpen[key] ?? expanded;
  const toggleAllLanes = () => {
    const next = !expanded;
    setExpanded(next);
    setLaneOpen({});
  };
  const toggleOneLane = (key: string) => {
    setLaneOpen((prev) => ({ ...prev, [key]: !(prev[key] ?? expanded) }));
  };

  const sessionRow = (sess: InboxSession, canPick: boolean, markWorkers: boolean) => {
    const title = cleanTitle(sess.title || "") || t("Untitled session");
    const project = getProjectName(sess.git_root, sess.project_path);
    return (
      <div
        key={sess._id}
        className="group flex w-full items-center gap-1.5 rounded-[4px] px-1 py-1 hover:bg-sol-bg-alt/70 transition-colors modern:rounded-control modern:duration-press modern:ease-ui"
      >
        {canPick && (
          <CalmCheckbox
            checked={chosenIds.has(sess._id)}
            disabled={busy}
            onChange={() => togglePick(sess._id)}
            title={subagentIds.has(sess._id) && !chosenIds.has(sess._id) ? t("Subagent worker, left out by default: its parent has usually moved on") : isContextFull(sess) ? t("Compacted by the continue (its context is full)") : t("Restarted by the continue")}
            ariaLabel={t("Include this session in the restart")}
          />
        )}
        <button
          type="button"
          onClick={() => onOpen?.(sess)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={project ? `${title} · ${project}` : title}
        >
          {mixedCauses && <AuthErrorBadge kind={sess.pending_api_error_kind} agentType={sess.agent_type} />}
          <span className={`min-w-0 flex-1 truncate text-meta ${runsInParentProcess(sess) && !chosenIds.has(sess._id) ? "text-sol-text-dim" : "text-sol-text"}`}>
            {title}
          </span>
          {markWorkers && runsInParentProcess(sess) && <span className="shrink-0 text-mark text-sol-text-dim">{t("worker")}</span>}
          {canPick && sess.context_tokens && reloads(sess) && formatShare(shareOfRemaining(sess.context_tokens)) ? (
            <span
              className="shrink-0 text-mark tabular-nums text-sol-amber"
              title={`${formatTokens(sess.context_tokens)} tokens${contextWindowOf(sess) ? ` of the ${formatTokens(contextWindowOf(sess)!)} its model holds` : ""}${formatShare(contextShareOf(sess)) ? ` (${formatShare(contextShareOf(sess))} full)` : ""}, reloaded in full on restart`}
            >
              {formatShare(shareOfRemaining(sess.context_tokens))}
            </span>
          ) : null}
          <span className="shrink-0 text-mark tabular-nums text-sol-text-dim" title={`Stopped ${new Date(blockAt(sess)).toLocaleString()}`}>
            {compactAge(Math.max(0, now - blockAt(sess)))}
          </span>
        </button>
        <button
          type="button"
          onClick={() => handleAcknowledge([sess._id])}
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-sol-text-dim opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-sol-bg-highlight hover:text-sol-text transition-opacity"
          title={t("Never restart this session: remove it from this list (a line step's session is stopped, so its run moves on)")}
          aria-label={t("Clear this session")}
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  };

  const singleWait = singleMachineOnly ? waits[0] : null;
  const singleWaitDevice = singleWait ? rosterDeviceOf(machineRoster, singleWait.deviceId) : undefined;
  const singleWaitReason = singleWait ? machineWaitReason(singleWaitDevice) : null;
  const singleWaitIsLocal = !!singleWait && !!localDeviceId && singleWait.deviceId === localDeviceId;
  const singleWaitName = singleWaitDevice ? deviceDisplayName(singleWaitDevice) : t("Machine");
  const oldestWaitSince = hasWaits ? Math.min(...waits.map((w) => w.since)) : 0;
  const stuckReasons = new Map(
    waits.map((w) => [w.deviceId, machineWaitReason(rosterDeviceOf(machineRoster, w.deviceId))] as const),
  );

  const accountActionBar = hasBlocked && (actionLanes.length > 0 || chosenCompact.length > 0 || (safetyCount > 0 && !hasWaits)) ? (
    <div className="flex flex-wrap items-center gap-2">
      {(actionLanes.length > 0 || chosenCompact.length > 0) && (
        <Button variant="amber" size="xs" className="shrink-0 tabular-nums" onClick={handleContinue} disabled={busy || !chosen.length} title={continueTitle}>
          {busy
            ? (switchRow?.profile || switchRow?.email ? t("Switching…") : t("Continuing…"))
            : chosenCompact.length > 0 && !chosenContinue.length
              ? t("Compact {count}", { count: chosenCompact.length })
              : chosen.length
                ? t("Continue {count}", { count: chosen.length })
                : t("Continue")}
        </Button>
      )}
      {safetyCount > 0 && !hasWaits && (
        <Button
          variant={actionLanes.length === 0 && chosenCompact.length === 0 ? "amber" : "outline"}
          size="xs"
          className="shrink-0"
          onClick={() => {
            if (safetyCount === 1) {
              onOpen?.(safetyBlocked[0]);
            } else {
              setExpanded(true);
              setLaneOpen((m) => ({ ...m, unlaned: true }));
            }
          }}
        >
          {safetyCount === 1 ? t("Review safety stop") : t("Review {count} safety stops", { count: safetyCount })}
        </Button>
      )}
      {dismissing && (
        <span className="text-mark text-sol-text-dim" title={dismissTitle.replace(/^;\s*/, "")}>
          {t("+{count, plural, one {# worker} other {# workers}} cleared", { count: skippedWorkers.length })}
        </span>
      )}
    </div>
  ) : null;

  const showFooter = !hasWaits || singleMachineOnly;

  return (
    <div
      data-blocked-banner
      className={`mx-2 mt-2 mb-1.5 overflow-hidden rounded-md border border-sol-amber/25 bg-sol-card cc-blocked-banner-in modern:rounded-card modern:border-sol-amber/25 modern:bg-sol-card ${fresh ? "cc-blocked-banner-glow" : ""}`}
    >
      {lanes.some((lane) => lane.state === "wait") && <AccountPoolFeeder />}

      <div className="flex items-start gap-1.5 bg-sol-amber/[0.06] px-2.5 py-2 dark:bg-sol-amber/[0.08]">
        {singleWait && singleWaitReason ? (
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <DeviceIcon d={singleWaitDevice ?? FALLBACK_WAIT_DEVICE} className="h-3.5 w-3.5 shrink-0 text-sol-amber" />
              <span className="min-w-0 truncate text-meta font-semibold text-sol-text">
                {singleWaitName}
                {singleWaitIsLocal && <span className="ml-1 font-normal text-mark text-sol-text-dim">{t("(here)")}</span>}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-1 pl-5 text-mark tabular-nums">
              <span className={`font-medium ${singleWaitReason === "offline" || singleWaitReason === "unreachable" ? "text-sol-orange" : singleWaitReason === "overloaded" ? "text-sol-amber" : "text-sol-text-muted"}`}>
                {machineWaitStatusLabel(singleWaitReason)}
              </span>
              <span className="text-sol-text-dim">·</span>
              <span className="text-sol-text-dim">{compactAge(now - singleWait.since)}</span>
              <span className="text-sol-text-dim">·</span>
              <span className="text-sol-text-dim">
                {t("{count, plural, one {# waiting} other {# waiting}}", { count: singleWait.rows.length })}
              </span>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-sol-amber" />
            <span className="min-w-0 flex-1 truncate text-meta font-semibold text-sol-text">
              {hasBlocked && hasWaits
                ? t("{blocked} blocked · {waiting} waiting", { blocked: blocked.length, waiting: stuckTotal })
                : hasWaits
                  ? t("{count, plural, one {# session} other {# sessions}} waiting on {machines} machines", { count: stuckTotal, machines: waits.length })
                  : singleUnlanedOnly
                    ? t("1 session · {cause}", { cause: headlineOn })
                    : t("{count} blocked on {cause}", { count: countLabelOf(blocked), cause: headlineOn })}
            </span>
            {!hasWaits && latestBlockAt > 0 && (
              <span
                className="ml-auto shrink-0 text-mark tabular-nums text-sol-text-dim whitespace-nowrap"
                title={`${blocked.length > 1 ? t("Most recent block: ") : t("Blocked ")}${new Date(latestBlockAt).toLocaleString()}`}
              >
                {compactAge(Math.max(0, now - latestBlockAt))}
              </span>
            )}
            {!hasBlocked && hasWaits && oldestWaitSince > 0 && (
              <span
                className="ml-auto shrink-0 text-mark tabular-nums text-sol-text-dim whitespace-nowrap"
                title={t("Oldest waiting session: {time}", { time: new Date(oldestWaitSince).toLocaleString() })}
              >
                {compactAge(Math.max(0, now - oldestWaitSince))}
              </span>
            )}
          </div>
        )}
        <button
          type="button"
          onClick={closeBanner}
          className="shrink-0 rounded px-1.5 py-0.5 text-mark text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text transition-colors modern:rounded-control modern:duration-press modern:ease-ui"
          title={t("Snooze for 24h — the header pill brings this back anytime")}
          aria-label={t("Snooze this banner")}
        >
          {t("Snooze")}
        </button>
      </div>

      {proposal && (
        <BlockedProposalCallout
          proposal={proposal}
          proposedLane={proposedLane}
          proposalKey={proposalKey}
          usingProposal={!!proposedLane && laneTarget(proposedLane)?.key === proposalKey}
          busy={busy}
          onPickAccount={setLaneAccount}
        />
      )}

      {/* The big sign-in CTA belongs only to a LOGIN incident — the same
          condition that makes the headline read "blocked on login". In a mixed
          fleet (limits + a few signed out) the remedy the banner leads with is
          continue/switch; a loud sign-in button under "usage limits" reads as
          the wrong fix. */}
      {hasBlocked && authCount > 0 && limitCount === 0 && connCount === 0 && fatalCount === 0 && safetyCount === 0 && signInDevice && signInIds.length > 0 && (
        <div className="border-t border-sol-border/35 px-2.5 py-2">
          <SignInCta device={signInDevice} authSessionIds={signInIds} disabled={busy} />
        </div>
      )}

      {(lanes.length > 0 || waits.length > 0 || unlaned.length > 0) && (
        <div className="divide-y divide-sol-border/35 border-t border-sol-border/35">
          {lanes.map((lane) => {
            const rows = blockedSorted.filter((sess) => laneOf.get(sess._id) === lane);
            const canAct = lane.state === "continue" || lane.state === "switch";
            const workers = rows.filter(runsInParentProcess).length;
            const plain = rows.length - workers;
            const countLabel = countLabelOf(rows, " · ");
            const laneExpanded = isLaneOpen(`acct:${lane.key}`);
            return (
              <BlockedLaneRow
                key={lane.key}
                lane={lane}
                now={now}
                target={laneTarget(lane)}
                recommendedKey={lane === proposedLane ? proposalKey ?? undefined : undefined}
                localDeviceId={localDeviceId}
                busy={busy}
                onPick={(key) => setLaneAccount(lane, key)}
                recoveryDevice={recoveryDevice}
                countLabel={countLabel}
                expanded={laneExpanded}
                onToggleExpand={multiLane ? () => toggleOneLane(`acct:${lane.key}`) : undefined}
              >
                {laneExpanded && (
                  <>
                    {lane === leadLane && chosen.length > 0 && reloadTokens > 0 && (
                      <div className="mt-1.5 text-meta leading-snug text-sol-text-muted" title={restartCostTip}>
                        {"Restart rereads "}
                        <span className="font-medium text-sol-amber">{restartTotal}</span>
                        {restartTotalSuffix}
                      </div>
                    )}
                    <div className="mt-2 max-h-[168px] overflow-y-auto scrollbar-auto border-t border-sol-border/30 pt-1 pb-1 divide-y divide-sol-border/20">
                      {canAct && pickAllRow(rows)}
                      {rows.map((sess) => sessionRow(sess, canAct, workers > 0 && plain > 0))}
                    </div>
                  </>
                )}
              </BlockedLaneRow>
            );
          })}

          {hasBlocked && hasWaits && (lanes.length > 0 || chosenCompact.length > 0) && (
            <div className="flex flex-wrap items-center gap-2 bg-sol-bg-alt/25 px-2.5 py-1.5">
              {accountActionBar}
              <button
                type="button"
                onClick={() => handleAcknowledge(blocked.filter((s) => laneOf.has(s._id) || isContextFull(s)).map((s) => s._id))}
                title={t("Never restart these: clear them from this list (line steps' sessions are stopped, so their runs move on)")}
                className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text transition-colors modern:rounded-control"
              >
                {t("Clear")}
              </button>
            </div>
          )}

          {unlaned.length === 1 && (
            <div className="group flex items-center gap-1.5 px-2.5 py-2 hover:bg-sol-bg-alt/60 transition-colors modern:duration-press modern:ease-ui">
              {pickableIds.has(unlaned[0]._id) && !singleUnlanedOnly ? (
                <CalmCheckbox
                  checked={chosenIds.has(unlaned[0]._id)}
                  disabled={busy}
                  onChange={() => togglePick(unlaned[0]._id)}
                  title={isContextFull(unlaned[0]) ? t("Compacted by the continue (its context is full)") : t("Restarted by the continue")}
                  ariaLabel={t("Include this session in the restart")}
                />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-sol-amber" />
              )}
              <button
                type="button"
                onClick={() => onOpen?.(unlaned[0])}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                title={cleanTitle(unlaned[0].title || "") || t("Untitled session")}
              >
                <span className="min-w-0 flex-1 truncate text-meta font-medium text-sol-text">
                  {cleanTitle(unlaned[0].title || "") || t("Untitled session")}
                </span>
                {!singleUnlanedOnly && (
                  <>
                    <AuthErrorBadge kind={unlaned[0].pending_api_error_kind} agentType={unlaned[0].agent_type} />
                    <span className="shrink-0 text-mark tabular-nums text-sol-text-dim">
                      {compactAge(Math.max(0, now - blockAt(unlaned[0])))}
                    </span>
                  </>
                )}
              </button>
              {!singleUnlanedOnly && (
                <button
                  type="button"
                  onClick={() => handleAcknowledge([unlaned[0]._id])}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-sol-text-dim opacity-60 hover:opacity-100 hover:bg-sol-bg-highlight hover:text-sol-text transition-opacity"
                  title={t("Never restart this session: remove it from this list (a line step's session is stopped, so its run moves on)")}
                  aria-label={t("Clear this session")}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {unlaned.length > 1 && (
            <div>
              {hasWaits ? (
                <>
                  <button
                    type="button"
                    onClick={() => toggleOneLane("unlaned")}
                    aria-expanded={isLaneOpen("unlaned")}
                    className="flex w-full items-center gap-1.5 px-2.5 py-2 text-left transition-colors hover:bg-sol-bg-alt/60"
                  >
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-sol-amber" />
                    <span className="min-w-0 flex-1 truncate text-meta font-medium text-sol-text">
                      {unlanedGroupLabel(unlaned)}
                    </span>
                    <span className="shrink-0 text-mark tabular-nums text-sol-text-dim">
                      {compactAge(Math.max(0, now - blockAt(unlaned[0])))}
                    </span>
                    <ChevronRight className={`h-3 w-3 shrink-0 text-sol-text-dim transition-transform duration-150 ${isLaneOpen("unlaned") ? "rotate-90" : ""}`} />
                  </button>
                  {isLaneOpen("unlaned") && (
                    <div className="px-2.5 pb-2 divide-y divide-sol-border/20">
                      {unlaned.map((sess) => sessionRow(sess, pickableIds.has(sess._id), false))}
                    </div>
                  )}
                </>
              ) : (
                expanded && (
                  <div className="px-2.5 py-1.5 divide-y divide-sol-border/20">
                    {pickAllRow(unlaned)}
                    {unlaned.map((sess) => sessionRow(sess, pickableIds.has(sess._id), true))}
                  </div>
                )
              )}
            </div>
          )}

          {waits.map((w) => (
            <StuckMachineLaneRow
              key={w.deviceId}
              wait={w}
              device={rosterDeviceOf(machineRoster, w.deviceId)}
              now={now}
              localDeviceId={localDeviceId}
              stuckReasons={stuckReasons}
              expanded={isLaneOpen(`wait:${w.deviceId}`)}
              onToggleExpand={multiLane ? () => toggleOneLane(`wait:${w.deviceId}`) : undefined}
              collapsible={multiLane}
              hideHeader={singleMachineOnly}
              onOpen={onOpen}
            />
          ))}
        </div>
      )}

      {showFooter && (
        <div className="flex flex-wrap items-center gap-2 border-t border-sol-border/35 bg-sol-bg-alt/35 px-2.5 py-1.5 dark:bg-sol-bg-alt/25 modern:bg-sol-bg-alt/50">
          {hasBlocked && accountActionBar}
          {!singleUnlanedOnly && (
            <button
              type="button"
              onClick={toggleAllLanes}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-meta font-medium text-sol-text-muted hover:text-sol-text transition-colors modern:rounded-control"
            >
              <ChevronRight className={`h-3 w-3 shrink-0 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`} />
              {expanded ? t("Hide list") : t("Show list")}
            </button>
          )}
          {hasBlocked && (
            <button
              type="button"
              onClick={() => handleAcknowledge(blocked.map((sess) => sess._id))}
              title={t("Don't restart these — clear all of them from this list (line steps' sessions are stopped, so their runs move on)")}
              className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-meta text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text transition-colors disabled:opacity-50 modern:rounded-control"
            >
              {blocked.length === 1 ? t("Clear") : t("Clear all")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
