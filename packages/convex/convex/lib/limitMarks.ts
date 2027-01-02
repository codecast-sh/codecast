// What a 5 hour limit banner proves about an account, kept per owner and login
// (account_limits) so every machine that runs on it knows. The meter alone does not:
// it is read by one machine, and when that machine could not read it, others
// kept moving onto an account that had already refused sessions elsewhere
// (2026-12-28, six machines). A weekly or spend banner is matched to its
// account by its reset instead (spendCaps.ts).
import type { Doc, Id } from "../_generated/dataModel";
import { readsSession, type CcUsage } from "@codecast/shared/contracts";
import { fleetAccount } from "../ccAccountsShared";
import { runsOnClaudeProfile } from "../sessionLaunch";
import { pooledPinOffStore } from "./modelRoom";
import { SESSION_RESET_MATCH_MS } from "./spendCaps";

const key = (email?: string | null) => (email ?? "").trim().toLowerCase();

type Metered = { email?: string; usage?: CcUsage | null };

/**
 * The account a banner is about. A session pinned to an account ran on it,
 * unless its meter shows a live window that resets at another time. Without a
 * pin, a running session keeps the account it started with after its machine
 * moves, so the machine's account is not proof.
 * The account whose own window resets then is. With no such window the
 * machine's account is taken, but only when the machine was already on it and
 * its meter does not show a live window that resets at another time.
 */
export function accountAtLimit(input: { until: number; at: number; profiles: readonly Metered[]; fleetEmail?: string; fleetSince?: number; pinned?: string }): string | undefined {
  const { until, at, profiles } = input;
  const pinned = key(input.pinned);
  const elsewhere = (resets?: number) => resets !== undefined && resets > at && Math.abs(resets - until) > SESSION_RESET_MATCH_MS;
  if (pinned && !profiles.some((p) => key(p.email) === pinned && elsewhere(p.usage?.session?.resets_at))) return pinned;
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

export type LimitMark = Pick<Doc<"account_limits">, "limit_until" | "limit_seen_at">;

/** A meter with its account's mark applied: the 5 hour window is spent until
 *  the printed reset, unless that window was itself measured after the banner.
 *  A newer reading of the week alone keeps its week and stays spent. */
export function withLimitMark<U extends CcUsage | null | undefined>(usage: U, mark: LimitMark | null | undefined, now: number): U | CcUsage {
  const { limit_until: until, limit_seen_at: seen } = mark ?? {};
  if (!until || !seen || until <= now || (readsSession(usage) && usage!.fetched_at > seen)) return usage;
  // Extra credits that still read as available did not stop the refusal.
  return { ...usage, fetched_at: Math.max(seen, usage?.fetched_at ?? 0), session: { percent: 100, resets_at: until }, extra: undefined };
}

/** The accounts found at their limit, by address. */
export type LimitMarks = Map<string, LimitMark>;

/** Adds a login's mark, the newest banner standing. */
export function noteMark(marks: LimitMarks, login: string, mark: LimitMark | null | undefined): void {
  if (mark && (marks.get(key(login))?.limit_seen_at ?? 0) < mark.limit_seen_at) marks.set(key(login), mark);
}

/** Profiles with marks applied, every copy of a login alike. */
export function applyLimitMarks<P extends Metered>(profiles: P[], marks: LimitMarks, now: number): P[] {
  if (!marks.size) return profiles;
  return profiles.map((p) => {
    const usage = withLimitMark(p.usage, marks.get(key(p.email)), now);
    return usage === p.usage ? p : { ...p, usage };
  });
}

/** Marks the accounts this machine's parked sessions stopped on. Every park
 *  counts, since the only one that names an account can be older than a burst
 *  of others. `readProfiles` gives the machine's accounts with their meters as
 *  read, without marks: the reset in a mark is a banner's own, so it says
 *  nothing about whose the next banner is. It is called only when a park names a reset still ahead.
 *  Returns the account each such park names, by conversation; one that names none is left out. */
export async function markLimits(
  ctx: { db: any },
  machine: Doc<"devices">,
  parks: readonly Doc<"conversations">[],
  readProfiles: () => Promise<(Metered & { pool_share_id?: string })[]>,
  now: number,
): Promise<Map<string, string>> {
  const named = new Map<string, string>();
  const limits = parks
    .filter((c) => c.owner_device_id === machine.device_id && c.pending_api_error_kind === "limit" && c.agent_type !== "codex" && !runsOnClaudeProfile(c))
    .flatMap((c) => (c.session_limit && c.session_limit.until > now ? [{ ...c.session_limit, pin: c.cc_account, id: c._id }] : []));
  if (!limits.length) return named;
  const profiles = await readProfiles();
  const fleet = fleetAccount(machine.cc_accounts, now);
  const marks: LimitMarks = new Map();
  const fleetSince = machine.cc_accounts?.active_since;
  for (const { until, at, pin, repinned, id } of limits) {
    // A pooled copy runs only while it is the machine's own account, so a pin
    // on one the machine is off says no more than no pin.
    const pinned = pooledPinOffStore(pin, machine.cc_accounts?.profiles, fleet.profile) ? undefined : pin;
    const email = accountAtLimit(repinned
      ? { until, at, profiles }
      : pinned
        // A pin this machine has no login for says nothing about its own account.
        ? { until, at, profiles, pinned: machine.cc_accounts?.profiles.find((p) => p.name === pinned)?.email }
        : { until, at, profiles, fleetEmail: fleet.email, fleetSince });
    if (!email) continue;
    named.set(id, email);
    noteMark(marks, email, { limit_until: until, limit_seen_at: at });
  }
  for (const [email, mark] of marks) {
    // A machine can hold the login twice: its person's own, and a copy of the
    // one a teammate shares. The banner is about both.
    const owners = new Set<Id<"users">>();
    for (const p of profiles) {
      if (key(p.email) !== email) continue;
      const share: Doc<"account_shares"> | null = p.pool_share_id ? await ctx.db.get(p.pool_share_id as Id<"account_shares">) : null;
      if (!p.pool_share_id) owners.add(machine.user_id);
      else if (share) owners.add(share.user_id);
    }
    // A keychain login with no saved profile here can be saved on another machine.
    if (!owners.size) owners.add(machine.user_id);
    for (const owner of owners) {
      const row: Doc<"account_limits"> | null = await ctx.db
        .query("account_limits")
        .withIndex("by_user_email", (q: any) => q.eq("user_id", owner).eq("email", email))
        .first();
      // The newest banner stands, a later one of the same reset included: a
      // meter read between the two outranks the first (withLimitMark). A
      // machine that reports an older banner late changes nothing.
      if (!row) await ctx.db.insert("account_limits", { user_id: owner, email, ...mark });
      else if (row.limit_seen_at < mark.limit_seen_at) await ctx.db.patch(row._id, mark);
    }
  }
  return named;
}
