// The one manual recovery for a session parked on a usage limit: continue it
// on the freshest OTHER saved account with room left, by the same rule
// auto-switch chooses from (fallbackProfiles). When the machine has proposed a
// target, that proposal is the account. Web's park card and the phone's
// recovery banner both read and act through here.

import { AUTO_CONTINUE_WINDOW_MS, AUTO_SWITCH_ATTEMPT_EVIDENCE_MS, fleetAccount, followsCodexLogin, freshCodexMeter, recoveryModeOf, type CcUsage, type LoginDevice } from "@codecast/convex/convex/ccAccountsShared";
import { classifyApiErrorBanner, fallbackProfiles, labeledUsageWindows, livePercent, modelLimitFamily, isUsageExhausted, peggedWindow, pendingProposal, switchTargets } from "@codecast/shared/contracts";
import { commitModelChange } from "./modelSwitch";
import { useInboxStore } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import { requestAccountSwitchCommand } from "./sessionCommands";

export type LimitProfile = {
  codexSwitch?: { deviceId: string; from: string };
  reserved_for?: string;
  name: string; email?: string; usage?: CcUsage; login_expired_at?: number; setup_token?: { stored_at: number; expires_at: number } };

export function isCodexAgent(agentType: string | null | undefined): boolean {
  return agentType === "codex" || agentType === "codex_cli";
}

/** A managed host has the active grant only. Its primary owns the saved
 * alternatives and recovery mode. Independent devices keep their own meter. */
export function codexPoolDevice<D extends LoginDevice & { codex_switchable?: boolean; online?: boolean }>(
  owner: D | undefined, devices: readonly D[],
): D | undefined {
  if (!owner?.is_remote || !owner.online) return owner;
  const primary = devices.find(d => d.codex_switchable && d.online);
  return primary && followsCodexLogin(owner.device_id, primary, devices) ? primary : owner;
}

/** The ChatGPT login a machine's Codex sessions run on. */
export function codexActiveProfile(device: any): LimitProfile | undefined {
  const profiles: LimitProfile[] = device?.codex_accounts?.profiles ?? [];
  const email = device?.codex_accounts?.active_email;
  return email ? profiles.find((p) => p.email === email) : profiles.length === 1 ? profiles[0] : undefined;
}

/** The ChatGPT login one Codex session spends. Codex holds the login it started
 *  with after the machine signs into another, so the recorded account goes
 *  first, and an account this machine no longer lists has no meter to read. */
export function codexSessionLogin(device: any, account: string | null | undefined): LimitProfile | undefined {
  if (!account) return codexActiveProfile(device);
  const profiles: LimitProfile[] = device?.codex_accounts?.profiles ?? [];
  return profiles.find((p) => p.name === account || p.email === account);
}

/** Will the recovery loop still act on a park when its account opens at `at`?
 *  Switching accounts by itself, it acts on any park. In the other modes that
 *  resume it leaves one older than AUTO_CONTINUE_WINDOW_MS alone (accountSwitch
 *  recentEnough), so a weekly limit that opens days later stays parked. It looks
 *  a little after the reset, never on it. An unknown reset promises nothing. */
export function resumesByItselfAt(device: any, parkedAt: number | undefined, at: number | undefined): boolean {
  if (!device) return false;
  const mode = recoveryModeOf({ cc_auto_switch: device.auto_switch, cc_recovery_ask: device.ask_first, cc_auto_continue: device.auto_continue });
  if (mode === "auto") return true;
  if (mode === "off" || parkedAt == null || at == null) return false;
  return at + RESET_LOOK_MARGIN_MS <= parkedAt + AUTO_CONTINUE_WINDOW_MS;
}
const RESET_LOOK_MARGIN_MS = 5 * 60_000;

/** When the login a machine's Codex sessions start on can next run one: now
 *  when its meter shows room, its reset when spent, undefined when unread. */
export function machineCodexOpensAt(device: any, now: number): number | undefined {
  const usage = codexActiveProfile(device)?.usage;
  if (!usage) return undefined;
  return isUsageExhausted(usage, now) ? peggedWindow(usage, now)?.resets_at : now;
}

/** When a login's meter was read with room after a park, or undefined. The same
 *  evidence the recovery loop continues on (decideAutoSwitch): a reading taken
 *  right after the park can still lag it, so only a settled one counts. */
export function meterSeenOpenAt(usage: CcUsage | undefined, parkedAt: number, now: number): number | undefined {
  if (!usage || usage.fetched_at < parkedAt + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS) return undefined;
  // `now` ticks coarsely, so a fresh reading can be ahead of it.
  return isUsageExhausted(usage, now) ? undefined : Math.min(usage.fetched_at, now);
}

/** The account the session ran on (fleet), and the best other one to continue
 *  on. `family` is the model whose week alone parked the session ("fable"):
 *  that week is per account, so the pick must have room on it. Ranked without
 *  it, a Fable park pointed at an account whose Fable week was as spent as the
 *  one it left, while the one account with Fable left went unoffered
 *  (2026-11-22). */
export function limitContinueTarget(device: any, now: number, live: boolean, family?: string, agentType?: string | null): { fleetEmail?: string; active?: LimitProfile; best?: LimitProfile } {
  if (isCodexAgent(agentType)) {
    const codex = device?.codex_accounts;
    const active = codexActiveProfile(device);
    const from = codex?.active_email;
    const current = { fleetEmail: from ?? active?.email, active };
    if (!live || !from || !device.codex_switchable || !device.device_id || device.is_remote || !device.online) return current;
    const saved: LimitProfile[] = codex.profiles ?? [];
    const eligible = fallbackProfiles(saved.filter(p => freshCodexMeter(p.usage, now)), from, now);
    const proposal = device.codex_proposal;
    const pick = eligible.find(p => proposal?.from === from && proposal.profile === p.name && proposal.to === p.email) ?? eligible[0];
    return pick ? { ...current, best: { ...pick, codexSwitch: { deviceId: device.device_id, from } } } : current;
  }
  const profiles: LimitProfile[] = device?.profiles ?? [];
  const fleetEmail = fleetAccount(device, now).email;
  const active = profiles.find((p) => p.email && p.email === fleetEmail);
  // Only while the park is live: a settled session's old proposal is history.
  const proposal = live && device ? pendingProposal([device], now) : null;
  // A model's room counts only where its meter proves it: an account that
  // reports no such window is unproven, never room (the switcher's rule too).
  const eligible = switchTargets(profiles, fleetEmail, now, family ? [family] : undefined)
    .filter((p) => !family || familyStandingLabel(p.usage ?? undefined, family, now) !== undefined);
  const proposed = proposal?.target_email ? eligible.find((p) => p.email === proposal.target_email) : undefined;
  return { fleetEmail, active, best: proposed ?? eligible[0] };
}

/** "Fable 22% used": an account's standing on one model's week, the window
 *  a model-only park turns on. Undefined when the account reports no such
 *  window. */
export function familyStandingLabel(usage: CcUsage | undefined, family: string, now: number): string | undefined {
  const w = usage ? labeledUsageWindows(usage).find((x) => x.name.toLowerCase().includes(family)) : undefined;
  return w ? `${w.name} ${Math.round(livePercent(w, now))}% used` : undefined;
}

/** The model family a limit-parked session's newest banner names when only
 *  that model's week is out ("fable"), else undefined. Reads the messages the
 *  store holds for it. */
export function parkedModelFamily(messages: ReadonlyArray<{ role?: string; content?: unknown }> | undefined): string | undefined {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages![i];
    if (m.role !== "assistant" || typeof m.content !== "string") continue;
    return classifyApiErrorBanner(m.content) === "limit" ? modelLimitFamily(m.content) : undefined;
  }
  return undefined;
}

/** The model to continue on when `family`'s week is out. */
export function otherModelFor(family: string): { key: string; label: string } {
  return family === "opus" ? { key: "sonnet", label: "Sonnet" } : { key: "opus", label: "Opus" };
}

/**
 * What a switch of the blocked sessions did, for its toast. A session on a
 * provider profile restarts with the others and stays on its profile, so it is
 * never counted among the ones that continue on the account.
 */
export function switchedLine(account: string, res: { conversations: number; on_profile?: number }): string {
  const kept = res.on_profile ?? 0;
  const moved = res.conversations - kept;
  return `Switching to ${account} — ${moved} blocked session${moved === 1 ? "" : "s"} will continue on it` +
    (kept > 0 ? `, ${kept} on a provider profile will continue on ${kept === 1 ? "that profile" : "their profiles"}` : "");
}

/** What a press for everything blocked says of the runs it left: they stay on their trigger's account, and acting on the session itself moves one. */
export function leftPinnedLine(count: number): string {
  return count === 1
    ? "1 trigger run stays on its trigger's account. Move it from the session itself"
    : `${count} trigger runs stay on their triggers' accounts. Move one from the session itself`;
}

/**
 * Continue a session parked on one model's limit on another model: the way on
 * when no other account has room on the spent model (limitContinueTarget with
 * its family finds none). The parked agent sits idle at its prompt, so /model
 * runs before the continue; both ride the outbox in order.
 */
export function continueOnModel(conversationId: string, model: string, notify: (message: string) => void): void {
  const s = useInboxStore.getState();
  const row = s.conversations[conversationId] ?? s.sessions[conversationId];
  void commitModelChange({
    conversationId,
    agentType: row?.agent_type,
    current: { model: row?.model, effort: row?.effort },
    sel: { model },
    blank: false,
    notify,
  });
  const clientId = s.addOptimisticMessage(conversationId, "continue");
  s.sendMessage(conversationId, "continue", undefined, clientId);
}

/** The switch reached no session and queued nothing: what it named had already
 *  recovered, so a painted "continue" was never sent and must come down. */
export function nothingToContinue(res: { conversations?: number; command_ids?: unknown[]; unreachable?: number; unswitchable?: number; replayed?: boolean } | null | undefined): boolean {
  return !!res && !res.replayed && !res.conversations && !res.command_ids?.length && !res.unreachable && !res.unswitchable;
}

/**
 * Continue one session on `best`: paint the "continue" it is about to receive,
 * stamp it revive-in-flight, and hand the daemon the same client id so the
 * echo replaces the painted bubble. A refusal takes the paint back, and so
 * does an answer that nothing was left to continue.
 */
export function continueOnAccount(conversationId: string, best: LimitProfile): void {
  if (!best.email) return;
  const store = useInboxStore.getState();
  const clientId = `acct-revive-${Math.random().toString(36).slice(2, 10)}-${conversationId}`;
  store.addOptimisticMessage(conversationId, "continue", undefined, clientId);
  store.markBlockedReviveRequested([conversationId]);
  const takeBack = () => {
    store.removeOptimisticMessage(conversationId, clientId);
    store.clearBlockedReviveRequested([conversationId]);
  };
  requestAccountSwitchCommand({
    ...(best.codexSwitch ? {
      device_id: best.codexSwitch.deviceId,
      codex_switch: { profile: best.name, from: best.codexSwitch.from, to: best.email },
      continue_blocked: false,
    } : { email: best.email }),
    conversation_ids: [conversationId],
    include_subagents: true,
    continue_client_ids: { [conversationId]: clientId },
  }, best.codexSwitch ? { profile: "codex:" + best.name, email: best.email } : { profile: best.name }).then(
    (res) => { if (nothingToContinue(res)) takeBack(); },
    (err: unknown) => { if (!isParkedDispatchError(err)) takeBack(); },
  );
}
