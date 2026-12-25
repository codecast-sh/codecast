// What a recovery leaves on a machine's row (cc_auto_switch_state), whether the
// loop or a person made it: the decision the park card explains, the attempts
// that keep the loop off an account it already tried, and the cooldown.

import type { Doc } from "../_generated/dataModel";
import { peggedWindowLabel, type CcUsage } from "@codecast/shared/contracts";
import {
  AUTO_SWITCH_CODEX_CONTINUE_KEY,
  AUTO_SWITCH_CONTINUE_KEY,
  fleetAccount,
  targetAccountEmail,
  usageStanding,
} from "../ccAccountsShared";

// Give a switch time to settle before acting again: the kill + resume +
// "continue" round trip takes a couple of minutes, and a premature second
// action would burn another account on sessions that were about to recover.
export const AUTO_SWITCH_COOLDOWN_MS = 3 * 60 * 1000;
const MAX_ATTEMPT_HISTORY = 64;

/** The switch state's attempt history with `keys` recorded at `at`, capped. */
export function appendAttempts(attempts: Array<{ profile: string; at: number }> | undefined, keys: Iterable<string>, at: number) {
  return [...(attempts ?? []), ...[...keys].map((profile) => ({ profile, at }))].slice(-MAX_ATTEMPT_HISTORY);
}

export type RecoveryDecisionKind = "switch" | "propose" | "continue" | "exhausted";
export type DecisionTarget = { name?: string; email?: string; usage?: CcUsage | null };

// The record every recovery leaves on the primary's auto-switch state, so the
// park card and the notification can say what happened and where the sessions
// went: the loop's switches, continues, proposals and exhaustions, and the
// recoveries a person started by hand. `accounts` is the inventory of the
// provider that parked: the machine's Claude accounts or its Codex ones.
export function recoveryDecision(
  accounts: Doc<"devices">["cc_accounts"],
  kind: RecoveryDecisionKind,
  parkedCount: number,
  now: number,
  target?: DecisionTarget,
) {
  const activeEmail = fleetAccount(accounts, now).email;
  const activeUsage = accounts?.profiles?.find((p) => p.email && p.email === activeEmail)?.usage;
  const pct = target ? usageStanding(target.usage, now).percent : null;
  return {
    kind,
    at: now,
    target_name: target?.name,
    target_email: target?.email,
    target_percent: pct ?? undefined,
    from_email: activeEmail,
    parked_count: parkedCount,
    pegged_window: peggedWindowLabel(activeUsage, now),
  };
}

/** The attempts a continue of these sessions counts as, one per provider. */
function continueKeys(blocked: Doc<"conversations">[]): Set<string> {
  return new Set(blocked
    .filter((c) => c.pending_api_error_kind === "limit")
    .map((c) => c.agent_type === "codex" ? AUTO_SWITCH_CODEX_CONTINUE_KEY : AUTO_SWITCH_CONTINUE_KEY));
}

// A recovery a person started: recorded as "manual" (so the loop's cooldown
// and attempt memory see it) with the decision it amounts to, so the park card
// can follow it the same way it follows the loop's own.
export async function recordManualRecovery(
  ctx: { db: any },
  device: Doc<"devices">,
  blocked: Doc<"conversations">[],
  now: number,
  switchTo?: { profile?: string; email?: string },
): Promise<void> {
  const state = device.cc_auto_switch_state ?? {};
  const profiles = device.cc_accounts?.profiles ?? [];
  const switching = !!(switchTo?.profile || switchTo?.email);
  const targetEmail = switching
    ? targetAccountEmail(device.cc_accounts, switchTo!)
    : fleetAccount(device.cc_accounts, now).email;
  const target = profiles.find((p) =>
    (targetEmail && p.email === targetEmail) || (switching && switchTo?.profile && p.name === switchTo.profile));
  await ctx.db.patch(device._id, {
    cc_auto_switch_state: {
      ...state,
      last_action_at: now,
      last_action: "manual",
      // A switch with nothing parked still names its target, so the hold has
      // a decision to keep even when the banner was already empty.
      last_decision: blocked.length > 0 || switching
        ? recoveryDecision(device.cc_accounts, switching ? "switch" : "continue", blocked.length, now, target ?? { email: targetEmail })
        : undefined,
      exhausted_at: undefined,
      attempts: appendAttempts(state.attempts, continueKeys(blocked), now),
    },
  });
}

// A person moved sessions on other machines. The primary's loop recovers those
// machines' parks too, so it leaves every park alone for a cooldown
// (othersMovedHold) and remembers the attempt, and an account it was
// recommending has had its answer. Nothing was done on this machine, so its own
// last action stands, with the hold and the park card that read it.
export async function recordOthersMoved(
  ctx: { db: any },
  device: Doc<"devices">,
  blocked: Doc<"conversations">[],
  now: number,
): Promise<void> {
  const state = device.cc_auto_switch_state ?? {};
  await ctx.db.patch(device._id, {
    cc_auto_switch_state: {
      ...state,
      others_moved_at: now,
      last_decision: state.last_decision?.kind === "propose" ? undefined : state.last_decision,
      exhausted_at: undefined,
      attempts: appendAttempts(state.attempts, continueKeys(blocked), now),
    },
  });
}

/** When the loop may act again after a person moved sessions on other machines, or null when it may now. */
export function othersMovedHold(state: { others_moved_at?: number }, now: number): number | null {
  const until = (state.others_moved_at ?? 0) + AUTO_SWITCH_COOLDOWN_MS;
  return until > now ? until : null;
}
