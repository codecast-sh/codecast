// The personal shares a heartbeat's account list keeps in step. A leaf, so
// users.ts (every heartbeat) does not load accountPool.ts.
import type { Doc, Id } from "../_generated/dataModel";
import { profileHasSetupToken } from "../ccAccountsShared";
import { normalizeEmail } from "./sessionAccount";

export type Share = Doc<"account_shares">;

export const HOUR_MS = 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// The personal pool: every account on every one of the owner's machines
// ---------------------------------------------------------------------------

export type HeartbeatAccounts = { profiles?: Array<{ email?: string; setup_token?: { expires_at: number }; pool_share_id?: string }> } | null | undefined;

/** The accounts a machine keeps as its own with a live setup-token: the ones it can seal. */
export function ownTokenEmails(accounts: HeartbeatAccounts, now: number): string[] {
  const out = new Set<string>();
  for (const p of accounts?.profiles ?? []) {
    if (!p.pool_share_id && p.email && profileHasSetupToken(p, now)) out.add(normalizeEmail(p.email));
  }
  return [...out].sort();
}

/**
 * Put every account this machine holds with a live setup-token into its
 * owner's personal pool: an account with no personal row gets one, which
 * seals it to each of the owner's machines (cloud hosts included) with no
 * step from them, whatever teams it is shared with. Runs from the heartbeat when the machine's set of such accounts
 * changes, and once an hour besides, so a row lost some other way (a team
 * deleted with its shares) comes back. Returns the emails it added.
 */
export async function ensurePersonalShares(
  ctx: any,
  userId: Id<"users">,
  deviceId: string,
  accounts: HeartbeatAccounts,
  previous: HeartbeatAccounts,
  lastSeen: number | undefined,
  now: number,
): Promise<string[]> {
  const emails = ownTokenEmails(accounts, now);
  if (!emails.length) return [];
  const changed = emails.join(",") !== ownTokenEmails(previous, now).join(",");
  if (!changed && lastSeen !== undefined && Math.floor(lastSeen / HOUR_MS) === Math.floor(now / HOUR_MS)) return [];
  const rows: Share[] = await ctx.db.query("account_shares").withIndex("by_user_email", (q: any) => q.eq("user_id", userId)).collect();
  const have = new Set(rows.filter((r) => !r.team_id).map((r) => r.email));
  const added = emails.filter((e) => !have.has(e));
  for (const email of added) {
    await ctx.db.insert("account_shares", { user_id: userId, provider: "claude", email, holder_device_id: deviceId, shared_at: now });
  }
  return added;
}
