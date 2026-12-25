// The one writer of account_pool_names: the `pool-` profiles a machine reported and the share each is a copy of. A leaf,
// so the heartbeat can use it.
import type { Id } from "../_generated/dataModel";

type Accounts = { profiles?: Array<{ name: string; pool_share_id?: string }> } | null | undefined;

const pooled = (accounts: Accounts) =>
  (accounts?.profiles ?? [])
    .filter((p) => p.pool_share_id || p.name.toLowerCase().startsWith("pool-"))
    .map((p) => ({ name: p.name, ...(p.pool_share_id ? { share_id: p.pool_share_id } : {}) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));

/** Keep a machine's row equal to what it reports. A machine with no pooled copy, now or on its last report, costs no read. */
export async function recordPoolNames(ctx: { db: any }, userId: Id<"users">, deviceId: string, accounts: Accounts, previous: Accounts): Promise<void> {
  const names = pooled(accounts);
  if (!names.length && !pooled(previous).length) return;
  const row = await ctx.db.query("account_pool_names").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId)).first();
  if (!names.length) { if (row) await ctx.db.delete(row._id); return; }
  if (!row) await ctx.db.insert("account_pool_names", { user_id: userId, device_id: deviceId, names });
  else if (JSON.stringify(pooled({ profiles: row.names.map((n: any) => ({ name: n.name, pool_share_id: n.share_id })) })) !== JSON.stringify(names)) await ctx.db.patch(row._id, { names });
}
