// What a 5 hour limit banner proves about an account, kept on the account's
// share rows so every machine that draws it knows. The meter alone does not:
// it is read by one machine, and when that machine could not read it, others
// kept moving onto an account that had already refused sessions elsewhere
// (2026-12-28, six machines). A weekly or spend banner is matched to its
// account by its reset instead (spendCaps.ts).
import type { Doc, Id } from "../_generated/dataModel";
import type { CcUsage } from "@codecast/shared/contracts";
import { isBannerTurn, newestSignificantMessage } from "../inboxFilters";
import { blockedAt, fleetAccount } from "../ccAccountsShared";
import { runsOnClaudeProfile } from "../sessionLaunch";
import { zonedWallToUtc } from "./spendCaps";

const WINDOW_MS = 5 * 3600_000;
// A banner prints its reset to the minute, and a meter can round it differently.
const RESET_MATCH_MS = 10 * 60_000;
// Parks read per pass: a fleet that parks together prints the same reset.
const PARKS_READ = 5;

const key = (email?: string | null) => (email ?? "").trim().toLowerCase();

/** The reset a 5 hour limit banner prints ("resets 6:10pm (UTC)"), which has
 *  a time and no date: the next such time after the banner. Undefined for any
 *  other banner, or for a reset no 5 hour window could have. */
export function sessionLimitUntil(content: string | null | undefined, bannerTs: number): number | undefined {
  if (!content || !/you['’]ve hit your (?:5-hour|session) limit\b/i.test(content)) return undefined;
  const m = content.match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!m) return undefined;
  if (Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2] ?? "0") > 59) return undefined;
  const hour = (Number(m[1]) % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  // The zone's own date can be a day either side of the UTC one.
  const day = new Date(bannerTs);
  for (const shift of [-1, 0, 1]) {
    const t = zonedWallToUtc(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + shift, hour, Number(m[2] ?? "0"), m[4]);
    if (t !== undefined && t > bannerTs && t - bannerTs <= WINDOW_MS + RESET_MATCH_MS) return t;
  }
  return undefined;
}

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
    .filter((p) => p.email && Math.abs((p.usage?.session?.resets_at ?? Infinity) - until) <= RESET_MATCH_MS)
    .map((p) => key(p.email)));
  if (matches.size === 1) return [...matches][0];
  if (matches.size > 1) return onFleet && matches.has(fleet) ? fleet : undefined;
  if (!onFleet) return undefined;
  const live = profiles.find((p) => key(p.email) === fleet)?.usage?.session?.resets_at;
  return live !== undefined && live > at ? undefined : fleet;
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

/** The newest mark among an account's rows. */
export function newestMark(rows: readonly Mark[]): Mark | undefined {
  return rows.reduce<Mark | undefined>((best, r) => ((r.limit_seen_at ?? 0) > (best?.limit_seen_at ?? 0) ? r : best), undefined);
}

/** The accounts found at their limit, by address. */
export type LimitMarks = Map<string, { limit_until: number; limit_seen_at: number }>;

/** Profiles with marks applied. An account nobody shares has no row to keep
 *  its mark on, so the decision being taken gets it from here. */
export function applyLimitMarks<P extends Metered>(profiles: P[], marks: LimitMarks | undefined, now: number): P[] {
  if (!marks?.size) return profiles;
  return profiles.map((p) => ({ ...p, usage: withLimitMark(p.usage, marks.get(key(p.email)), now) }));
}

/** Marks the accounts this machine's parked sessions stopped on, on their
 *  share rows, and returns the marks. `readProfiles` gives the machine's
 *  accounts with their current meters; it is called only when a banner with a
 *  reset still ahead needs its account named. */
export async function markLimits(
  ctx: { db: any },
  machine: Doc<"devices">,
  parks: readonly Doc<"conversations">[],
  readProfiles: () => Promise<(Metered & { pool_share_id?: string })[]>,
  now: number,
): Promise<LimitMarks> {
  const marks: LimitMarks = new Map();
  const read = parks
    .filter((c) => c.owner_device_id === machine.device_id && c.pending_api_error_kind === "limit" && c.agent_type !== "codex" && !c.cc_account && !runsOnClaudeProfile(c)
      // A stop older than the window prints a reset that has passed.
      && now - blockedAt(c) <= WINDOW_MS + RESET_MATCH_MS)
    .sort((a, b) => blockedAt(b) - blockedAt(a))
    .slice(0, PARKS_READ);
  const banners: { until: number; at: number }[] = [];
  for (const c of read) {
    const tail: Doc<"messages">[] = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", c._id))
      .order("desc")
      .take(8);
    const banner = newestSignificantMessage(tail);
    if (!banner || !isBannerTurn(banner) || typeof banner.timestamp !== "number") continue;
    const until = sessionLimitUntil(banner.content, banner.timestamp);
    if (until !== undefined && until > now) banners.push({ until, at: banner.timestamp });
  }
  if (!banners.length) return marks;
  const profiles = await readProfiles();
  const fleet = fleetAccount(machine.cc_accounts, now);
  for (const { until, at } of banners) {
    const email = accountAtLimit({ until, at, profiles, fleetEmail: fleet.email, fleetSince: machine.cc_accounts?.active_since });
    if (email && (marks.get(email)?.limit_seen_at ?? 0) < at) marks.set(email, { limit_until: until, limit_seen_at: at });
  }
  for (const [email, mark] of marks) {
    const profile = profiles.find((p) => key(p.email) === email);
    const share: Doc<"account_shares"> | null = profile?.pool_share_id ? await ctx.db.get(profile.pool_share_id as Id<"account_shares">) : null;
    const rows: Doc<"account_shares">[] = await ctx.db
      .query("account_shares")
      .withIndex("by_user_email", (q: any) => q.eq("user_id", share?.user_id ?? machine.user_id).eq("email", share?.email ?? email))
      .collect();
    // The newest banner stands, a later one of the same reset included: a
    // meter read between the two outranks the first (withLimitMark). A machine
    // that reports an older banner late changes nothing.
    for (const row of rows) if ((row.limit_seen_at ?? 0) < mark.limit_seen_at) await ctx.db.patch(row._id, mark);
  }
  return marks;
}
