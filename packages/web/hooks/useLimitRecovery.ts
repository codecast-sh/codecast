"use client";

// Where one conversation's usage-limit park stands (lib/limitRecovery), read
// from the owner machine's recovery record, the revive this browser asked for,
// and the delivery of the recovery's "continue". The park card and the
// composer's status line both read it, so they never disagree about whether
// the session is parked or already on its way back.

import { useCoarseNow } from "./useCoarseNow";
import { accountProfilesOf } from "../lib/accountProfiles";
import { peggedWindow } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { BLOCKED_REVIVE_TTL_MS } from "../store/inboxOverlays";
import { useLiveSettings } from "./useSyncSettings";
import { codexPoolDevice, codexActiveProfile, codexSessionLogin, isCodexAgent, meterSeenOpenAt } from "../lib/limitContinue";
import { RESUMED_MATCH_MS, limitRecoveryAction, limitRecoveryPhase } from "../lib/limitRecovery";

export function useLimitRecovery(
  conversationId: string | undefined,
  parkedAt: number | undefined,
  live: boolean,
  localTarget?: string,
  // The reset the banner printed (parseLimitResetAt).
  printedResetAt?: number,
) {
  const now = useCoarseNow(30_000);
  const ownerDeviceId = useInboxStore((s) => (conversationId ? s.sessions[conversationId]?.owner_device_id : undefined));
  const codex = useInboxStore((s) => isCodexAgent(conversationId ? s.sessions[conversationId]?.agent_type : undefined));
  const codexAccount = useInboxStore((s) => (conversationId ? s.sessions[conversationId]?.codex_account : undefined));
  // A Codex profile session runs on its profile's own login: it has no meter
  // here, and the recovery loop leaves it to the person (onCodexLogin).
  const ownLogin = useInboxStore((s) => codex && !!(conversationId && s.sessions[conversationId]?.codex_profile));
  const reviveRequestedAt = useInboxStore((s) => (conversationId ? s.blockedReviveRequestedAt[conversationId] : undefined));
  // The newest queued-or-settled message on the conversation (fed while the
  // thread is open): a "continue" that landed after the recovery acted means
  // the restarted session has it and is picking the turn back up.
  const pending = useInboxStore((s) => (conversationId ? (s.pendingMessageStatus as Record<string, any>)[conversationId] : undefined));
  // A settled park is read too while it is recent, to say how it resumed.
  const recent = parkedAt != null && now - parkedAt < RESUMED_MATCH_MS;
  // Enrichment only: without it a park still says what closed and when it
  // opens, so a backend that cannot serve the roster costs the recovery
  // narration, never the park.
  const roster = useInboxStore((s) => (parkedAt != null && (live || recent) ? accountProfilesOf(s) : undefined));
  // Someone pressed for this session: the machine's next report says what came of it.
  useLiveSettings("accountProfiles", live && reviveRequestedAt != null && now - reviveRequestedAt < BLOCKED_REVIVE_TTL_MS);
  const devices = roster?.devices ?? [];
  const owner = devices.find((d) => d.device_id === ownerDeviceId);
  const device = codex && ownerDeviceId ? codexPoolDevice(owner, devices) : owner ?? devices.find((d) => !d.is_remote && d.online);
  const state = device?.auto_switch_state;
  const login = codex && !ownLogin ? codexSessionLogin(device, codexAccount) : undefined;
  const found = limitRecoveryAction({
    parkedAt,
    lastAction: ownLogin && state?.last_action !== "manual" ? undefined : state?.last_action,
    lastActionAt: state?.last_action_at,
    decision: state?.last_decision,
    codexDecision: state?.codex_decision,
    localRequestAt: reviveRequestedAt,
    localTarget,
    codex,
  });
  // Name the target by its saved profile when the record carried only an email.
  const action = found && {
    ...found,
    target: codex
      // A continue or a reset credit keeps the login the session already runs on.
      ? found.target ?? login?.email ?? codexAccount ?? undefined
      : device?.profiles?.find((p) => p.email === found.target)?.name ?? found.target,
  };
  const continueDelivered = !!action && pending?.status === "delivered" &&
    String(pending.content ?? "").trim().toLowerCase() === "continue" &&
    (pending.created_at ?? 0) >= action.at - 5_000;
  // Codex prints its reset without a zone; the login's meter has the instant,
  // and once it is read again with room, the window is open whatever was printed.
  const spentWindow = login && live && parkedAt != null ? peggedWindow(login.usage, parkedAt) : undefined;
  const seenOpenAt = live && parkedAt != null ? meterSeenOpenAt(login?.usage, parkedAt, now) : undefined;
  const knownResetAt = spentWindow?.resets_at;
  const resetAt = seenOpenAt != null && !(knownResetAt != null && knownResetAt <= now) ? seenOpenAt : knownResetAt ?? printedResetAt;
  // The loop decides a Codex resume from the machine's current login alone.
  const onMachineLogin = codex && !ownLogin && (!!login || !codexAccount) && login === codexActiveProfile(device);
  return { now, device, codex, ownLogin, onMachineLogin, login, spentWindow, resetAt, seenOpen: resetAt === seenOpenAt && seenOpenAt != null, phase: limitRecoveryPhase({ live, parkedAt, action, now, continueDelivered }) };
}
