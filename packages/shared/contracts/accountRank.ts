// The order in which a machine tries the accounts it may move to
// (fallbackProfiles, usageLimits.ts), so machines leaving a full account
// spread out over the others.
import { fallbackProfiles, headroomScore, type CcUsage } from "./usageLimits";

/** The row for a login a machine is signed in to but has not saved as a profile. */
export const UNSAVED_LOGIN_NAME = "(active login)";

/** Past this, an account is a last resort however few machines are on it. */
export const ROOMY_PERCENT = 80;

/** What a machine weighs beside the meters when it picks its next account. */
export type AccountChoice = {
  /** Machines on each account, by lowercased email. */
  machines?: ReadonlyMap<string, number>;
  /** Accounts kept for the machines this one belongs to (convex lib/accountSpread.ts). */
  kept?: ReadonlySet<string>;
};

/** What an account's row says about the machine choosing: how many other
 *  machines are on it, and whether it is kept for this one. The server puts it
 *  on the profiles it sends, so a card orders them as the server does. */
export type AccountPlacement = { on_machines?: number; kept?: boolean };

/**
 * Orders the accounts a machine may move to (fallbackProfiles, roomiest
 * first): its kept accounts while they have room, then accounts with room by
 * how few machines are on them, then the nearly spent, then the unmeasured.
 * Ties keep the order they came in.
 */
export function rankPlaced<P extends AccountPlacement & { usage?: CcUsage | null }>(profiles: readonly P[], now: number): P[] {
  const tier = (p: P) => {
    const used = headroomScore(p.usage, now);
    if (used < ROOMY_PERCENT) return p.kept ? 0 : 1;
    return used <= 100 ? 2 : 3;
  };
  return profiles
    .map((p) => ({ p, tier: tier(p), load: p.on_machines ?? 0 }))
    .sort((a, b) => a.tier - b.tier || a.load - b.load)
    .map((x) => x.p);
}

/** The accounts a machine may move to, best first, wherever they are listed for
 *  a person: the switcher's own order when the profiles carry a placement. */
export function switchTargets<P extends Parameters<typeof fallbackProfiles>[0][number] & AccountPlacement>(
  profiles: readonly P[],
  activeEmail: string | undefined,
  now: number,
  models?: readonly string[],
): P[] {
  return rankPlaced(fallbackProfiles([...profiles], activeEmail, now, models), now);
}

/** rankPlaced for profiles whose placement is still in the machine's choice. */
export function rankForMachine<P extends { email?: string; usage?: CcUsage | null }>(profiles: readonly P[], choice: AccountChoice | undefined, now: number): P[] {
  if (!choice) return [...profiles];
  return rankPlaced(profiles.map((p) => {
    const email = (p.email ?? "").trim().toLowerCase();
    return { p, usage: p.usage, on_machines: choice.machines?.get(email), kept: choice.kept?.has(email) };
  }), now).map((x) => x.p);
}
