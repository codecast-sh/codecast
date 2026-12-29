// What a 5 hour limit banner proves about an account, kept on the account's
// share rows so every machine that draws it knows. The meter alone does not:
// it is read by one machine, and when that machine could not read it, others
// kept moving onto an account that had already refused sessions elsewhere
// (2026-12-28, six machines). A weekly or spend banner is matched to its
// account by its reset instead (spendCaps.ts).
import type { Doc, Id } from "../_generated/dataModel";
import type { CcUsage } from "@codecast/shared/contracts";
import { fleetAccount } from "../ccAccountsShared";
import { runsOnClaudeProfile } from "../sessionLaunch";
import { SESSION_RESET_MATCH_MS } from "./spendCaps";

const key = (email?: string | null) => (email ?? "").trim().toLowerCase();

type Metered = { email?: string; usage?: CcUsage | null };

/**
 * The account a banner is about. A running session keeps the account it
 * started with after its machine moves, so the machine's account is not proof.
 * The account whose own window resets then is. With no such window the
 * machine's account is taken, but only when the machine was already on it and
 * its meter does not show a live window that resets at another time.
 */
export function accountAtLimit(input: { until: number; at: number; profiles: readonly Metered[]; fleetEmail?: string; fleetSince?: number }): string | undefined {
  const { until, at, profiles } = input;
  const fleet = key(input.fleetEmail);
  const onFleet = !!fleet && (input.fleetSince === undefined || input.fleetSince <= at);
  const matches = new Set(profiles
    .filter((p) => p.email && Math.abs((p.usage?.session?.resets_at ?? Infinity) - until) <= SESSION_RESET_MATCH_MS)
    .map((p) => key(p.email)));
  if (matches.size === 1) return [...matches][0];
  if (matches.size > 1) return onFleet && matches.has(fleet) ? fleet : undefined;
  if (!onFleet) return undefined;
  return profiles.some((p) => key(p.email) === fleet && (p.usage?.session?.resets_at ?? 0) > at) ? undefined : fleet;
}

type Mark = Pick<Doc<"account_shares">, "limit_until" | "limit_seen_at">;

/** A meter with its account's mark applied: the 5 hour window is spent until
 *  the printed reset, unless the meter was read after the banner. */
export function withLimitMark<U extends CcUsage | null | undefined>(usage: U, mark: Mark | null | undefined, now: number): U | CcUsage {
  const { limit_until: until, limit_seen_at: seen } = mark ?? {};
  if (!until || !seen || until <= now || (usage?.fetched_at ?? 0) > seen) return usage;
  // Extra credits that still read as available did not stop the refusal.
  return { ...usage, fetched_at: seen, session: { percent: 100, resets_at: until }, extra: undefined };
}

/** The accounts found at their limit, by address. */
export type LimitMarks = Map<string, { limit_until: number; limit_seen_at: number }>;

/** Adds the marks on an account's share rows, the newest banner standing. */
export function noteMarks(marks: LimitMarks, rows: readonly Pick<Doc<"account_shares">, "email" | "limit_until" | "limit_seen_at">[]): void {
  for (const { email, limit_until, limit_seen_at } of rows) {
    if (limit_until && limit_seen_at && (marks.get(key(email))?.limit_seen_at ?? 0) < limit_seen_at) marks.set(key(email), { limit_until, limit_seen_at });
  }
}

/** Profiles with marks applied, every copy of a login alike. */
export function applyLimitMarks<P extends Metered>(profiles: P[], marks: LimitMarks | undefined, now: number): P[] {
  if (!marks?.size) return profiles;
  return profiles.map((p) => {
    const usage = withLimitMark(p.usage, marks.get(key(p.email)), now);
    return usage === p.usage ? p : { ...p, usage };
  });
}

/** Marks the accounts this machine's parked sessions stopped on, on their
 *  share rows, and returns the marks: an account nobody shares has no row, so
 *  the decision being taken gets its mark from here. Every park counts, since
 *  the only one that names an account can be older than a burst of others.
 *  `readProfiles` gives the machine's accounts with their current meters; it
 *  is called only when a park names a reset still ahead. */
export async function markLimits(
  ctx: { db: any },
  machine: Doc<"devices">,
  parks: readonly Doc<"conversations">[],
  readProfiles: () => Promise<(Metered & { pool_share_id?: string })[]>,
  now: number,
): Promise<LimitMarks> {
  const marks: LimitMarks = new Map();
  const limits = parks
    .filter((c) => c.owner_device_id === machine.device_id && c.pending_api_error_kind === "limit" && c.agent_type !== "codex" && !c.cc_account && !runsOnClaudeProfile(c))
    .flatMap((c) => (c.session_limit && c.session_limit.until > now ? [c.session_limit] : []));
  if (!limits.length) return marks;
  const profiles = await readProfiles();
  const fleet = fleetAccount(machine.cc_accounts, now);
  for (const { until, at } of limits) {
    const email = accountAtLimit({ until, at, profiles, fleetEmail: fleet.email, fleetSince: machine.cc_accounts?.active_since });
    if (email && (marks.get(email)?.limit_seen_at ?? 0) < at) marks.set(email, { limit_until: until, limit_seen_at: at });
  }
  for (const [email, mark] of marks) {
    // A machine can hold the login twice, its own and a pool copy, and each
    // has rows under whoever shares it.
    const owners = new Set<Id<"users">>([machine.user_id]);
    for (const p of profiles) {
      if (!p.pool_share_id || key(p.email) !== email) continue;
      const share: Doc<"account_shares"> | null = await ctx.db.get(p.pool_share_id as Id<"account_shares">);
      if (share) owners.add(share.user_id);
    }
    for (const owner of owners) {
      const rows: Doc<"account_shares">[] = await ctx.db
        .query("account_shares")
        .withIndex("by_user_email", (q: any) => q.eq("user_id", owner).eq("email", email))
        .collect();
      // The newest banner stands, a later one of the same reset included: a
      // meter read between the two outranks the first (withLimitMark). A
      // machine that reports an older banner late changes nothing.
      for (const row of rows) if ((row.limit_seen_at ?? 0) < mark.limit_seen_at) await ctx.db.patch(row._id, mark);
    }
  }
  return marks;
}
