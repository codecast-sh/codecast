// The one writer of device_account_names: who a machine's accounts are, without the meters and times its report also
// carries. A leaf, so the heartbeat can use it.
import type { Id } from "../_generated/dataModel";
import { HOUR_MS } from "./personalShares";

type Reported = {
  cc_accounts?: { profiles?: Array<{ name: string; email?: string; pool_share_id?: string }> } | null;
  codex_accounts?: { profiles?: Array<{ email?: string }> } | null;
};
type Names = { profiles: Array<{ name: string; email?: string; pool_share_id?: string }>; codex_emails?: string[] };

function namesOf(d: Reported | null | undefined): Names | null {
  const profiles = (d?.cc_accounts?.profiles ?? [])
    .map((p) => ({ name: p.name, ...(p.email ? { email: p.email } : {}), ...(p.pool_share_id ? { pool_share_id: p.pool_share_id } : {}) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const codex = [...new Set((d?.codex_accounts?.profiles ?? []).flatMap((p) => (p.email ? [p.email] : [])))].sort();
  return profiles.length || codex.length ? { profiles, ...(codex.length ? { codex_emails: codex } : {}) } : null;
}
const same = (a: Names | null, b: Names | null) => JSON.stringify(a) === JSON.stringify(b);

/** Make a machine's row say what `device` reports; null for a machine that is gone. Writes only a difference. */
export async function setDeviceAccountNames(ctx: { db: any }, userId: Id<"users">, deviceId: string, device: Reported | null): Promise<"added" | "changed" | "removed" | "same"> {
  const names = namesOf(device);
  const row = await ctx.db.query("device_account_names").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
  if (!names) { if (row) await ctx.db.delete(row._id); return row ? "removed" : "same"; }
  if (!row) { await ctx.db.insert("device_account_names", { user_id: userId, device_id: deviceId, ...names }); return "added"; }
  if (same(names, namesOf({ cc_accounts: { profiles: row.profiles }, codex_accounts: { profiles: (row.codex_emails ?? []).map((email: string) => ({ email })) } }))) return "same";
  await ctx.db.patch(row._id, { profiles: names.profiles, codex_emails: names.codex_emails });
  return "changed";
}

/** The heartbeat's call: looks at the row when the machine's accounts changed, and once an hour besides, so a row lost or never made comes back. */
export async function beatDeviceAccountNames(ctx: { db: any }, userId: Id<"users">, deviceId: string, device: Reported, previous: (Reported & { last_seen?: number }) | null | undefined, now: number): Promise<void> {
  const hourTurned = previous?.last_seen === undefined || Math.floor(previous.last_seen / HOUR_MS) !== Math.floor(now / HOUR_MS);
  if (hourTurned || !same(namesOf(device), namesOf(previous))) await setDeviceAccountNames(ctx, userId, deviceId, device);
}
