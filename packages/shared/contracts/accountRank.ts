// The order in which a machine tries the accounts it may move to
// (fallbackProfiles, usageLimits.ts), so machines leaving a full account
// spread out over the others.
import { headroomScore, type CcUsage } from "./usageLimits";

/** Past this, an account is a last resort however few machines are on it. */
export const ROOMY_PERCENT = 80;

/** What a machine weighs beside the meters when it picks its next account. */
export type AccountChoice = {
  /** Machines on each account, by lowercased email. */
  machines?: ReadonlyMap<string, number>;
  /** Accounts kept for the machines this one belongs to (convex lib/accountSpread.ts). */
  kept?: ReadonlySet<string>;
};

/**
 * Orders the accounts a machine may move to (fallbackProfiles, roomiest
 * first): its kept accounts while they have room, then accounts with room by
 * how few machines are on them, then the nearly spent, then the unmeasured.
 * Ties keep the order they came in.
 */
export function rankForMachine<P extends { email?: string; usage?: CcUsage | null }>(profiles: readonly P[], choice: AccountChoice | undefined, now: number): P[] {
  if (!choice) return [...profiles];
  const emailOf = (p: P) => (p.email ?? "").trim().toLowerCase();
  const tier = (p: P) => {
    const used = headroomScore(p.usage, now);
    if (used < ROOMY_PERCENT) return choice.kept?.has(emailOf(p)) ? 0 : 1;
    return used <= 100 ? 2 : 3;
  };
  const load = (p: P) => choice.machines?.get(emailOf(p)) ?? 0;
  return profiles
    .map((p) => ({ p, tier: tier(p), load: load(p) }))
    .sort((a, b) => a.tier - b.tier || a.load - b.load)
    .map((x) => x.p);
}
