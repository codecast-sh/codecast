import { canCarrySessions, deadLoginWithRoom, fallbackProfiles, usableAgainAt } from "@codecast/shared/contracts";
import type { CcProfileMeta, UsageCache } from "./ccAccounts.js";

type Held = CcProfileMeta & { usage?: UsageCache["accounts"][string]; setup_token?: { expires_at: number } | null };

/** The accounts the fleet may move to besides `leaving`, in the order to try
 *  them: auto-switch's ranking (fallbackProfiles). With `orSpent`, accounts at
 *  their limit come after those with room, soonest reset first (an unknown
 *  reset last), as chooseLaunchAccount ranks them for a launch. Not on a
 *  signed-out machine that a sign-in would bring back sooner: on a spent
 *  account its sessions park on the limit, and nothing asks for that sign-in.
 *  `ownOnly` leaves out colleagues' pool copies, `poolOnly` all but copies. */
export function fleetCandidates<P extends Held>(
  held: readonly P[],
  leaving: string | undefined,
  now: number,
  opts: { orSpent?: boolean; ownOnly: boolean; poolOnly: boolean },
): P[] {
  const others = held.filter((p) => p.name !== leaving && (!opts.poolOnly || !!p.pool_share_id) && (!opts.ownOnly || !p.pool_share_id || !!p.pool_own));
  // Another copy of the same account can carry on where this one's login died or its token was revoked, but not where the account is refused.
  const left = held.find((p) => p.name === leaving);
  const leavingEmail = left?.access_refused_at && !left.token_revoked ? left.email : undefined;
  const withRoom = fallbackProfiles(others, leavingEmail, now);
  if (!opts.orSpent || (opts.ownOnly && deadLoginWithRoom(held, now))) return withRoom;
  const spent = others
    .filter((p) => p.email && p.email !== leavingEmail && canCarrySessions(p, now) && !withRoom.includes(p))
    .sort((a, b) => (usableAgainAt(a.usage, now) ?? Number.MAX_VALUE) - (usableAgainAt(b.usage, now) ?? Number.MAX_VALUE));
  return [...withRoom, ...spent];
}
