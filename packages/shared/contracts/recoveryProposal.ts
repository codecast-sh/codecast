// The account switch a machine recommends and waits for a yes on.
import { rankPlaced, type AccountPlacement } from "./accountRank";
import { fallbackProfiles, recoveryModeOf, usageStanding, type CcUsage, type RecoveryDecision } from "./usageLimits";

type ProposalDevice = {
  online?: boolean;
  is_remote?: boolean;
  active_email?: string;
  /** The account its sessions run on (fleetAccount), as the server resolved it. */
  fleet_email?: string;
  // Either spelling: the server row uses cc_*, the web roster uses the short names.
  cc_recovery_ask?: boolean | null;
  cc_auto_switch?: boolean | null;
  cc_auto_continue?: boolean | null;
  ask_first?: boolean | null;
  auto_switch?: boolean | null;
  auto_continue?: boolean | null;
  profiles?: ReadonlyArray<AccountPlacement & {
    name?: string;
    email?: string;
    usage?: CcUsage | null;
    login_expired_at?: number | null;
  }>;
  auto_switch_state?: { last_decision?: RecoveryDecision | null } | null;
};

function recoveryFlagsOf(d: ProposalDevice): {
  cc_recovery_ask?: boolean | null;
  cc_auto_switch?: boolean | null;
  cc_auto_continue?: boolean | null;
} | null {
  const ask = d.cc_recovery_ask ?? d.ask_first;
  const auto = d.cc_auto_switch ?? d.auto_switch;
  const cont = d.cc_auto_continue ?? d.auto_continue;
  if (ask === undefined && auto === undefined && cont === undefined) return null;
  return { cc_recovery_ask: ask, cc_auto_switch: auto, cc_auto_continue: cont };
}

/** The account switch a machine has recommended and is waiting on, if any.
 * Only an online primary machine can carry one out, so only those count; with
 * several, the newest ask wins. The one reading shared by the blocked sessions
 * banner and the per-session park card, so both surface the same question.
 *
 * A machine that is not in ask mode does not surface a stored ask: auto mode
 * switches on its own, and a proposal left over from an earlier setting would
 * ask for an approval that will never be the thing that happens.
 *
 * When `now` is passed and the device carries its profiles, the target is the
 * account a fresh ranking would pick, by the order the server recommends in
 * (rankPlaced), and the percent is that account's live
 * standing. The stored sentence is a snapshot; the meters move, and a frozen
 * "56% used" was still on screen after that account's week had pegged. */
export function pendingProposal(
  devices: ReadonlyArray<ProposalDevice> | undefined | null,
  now?: number,
): RecoveryDecision | null {
  let newest: RecoveryDecision | null = null;
  for (const d of devices ?? []) {
    if (d.online === false || d.is_remote) continue;
    const stored = d.auto_switch_state?.last_decision;
    if (stored?.kind !== "propose") continue;
    const flags = recoveryFlagsOf(d);
    if (flags && recoveryModeOf(flags) !== "ask") continue;
    let decision = stored;
    if (now != null && d.profiles) {
      const running = d.fleet_email ?? d.active_email;
      const best = rankPlaced(fallbackProfiles(d.profiles, running, now), now)[0];
      // Nothing left to recommend: a spent or signed-out target is not an ask.
      if (!best?.email) continue;
      const pct = usageStanding(best.usage, now).percent;
      decision = {
        ...stored,
        target_name: best.name ?? best.email,
        target_email: best.email,
        target_percent: pct ?? undefined,
        from_email: stored.from_email ?? running,
      };
    }
    if (!newest || decision.at > newest.at) newest = decision;
  }
  return newest;
}
