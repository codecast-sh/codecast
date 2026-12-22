// A pooled copy on a machine is signed in under the login of the person who shared it, and the copy's profile name is
// derived from that login (pool-mia.cole). The person who draws on it reads both in the account lists, the switch
// notice and the trial quota. When the sharer hides their address, every one of those reads goes through a PoolMasks:
// the login and the profile name become the sharer's name (numbered when two sharers share a name), the stored
// device row keeps the real ones for the daemon, and a switch sent back by the label resolves to them (unEmail, unName).
import type { Doc, Id } from "../_generated/dataModel";
import { loginFor, namerFor } from "./personNaming";

type Pooled = { name?: string; email?: string; pool_share_id?: string };
type Ctx = { db: any };

export class PoolMasks {
  private emails = new Map<string, { raw: string; label: string }>();
  private names = new Map<string, { raw: string; label: string }>();
  private labels = new Map<string, string>();
  private profileLabels = new Map<string, string>();

  add(rawEmail: string | undefined, rawNames: string[], label: string) {
    if (rawEmail) this.emails.set(rawEmail.trim().toLowerCase(), { raw: rawEmail, label });
    this.labels.set(label.toLowerCase(), rawEmail ?? "");
    const slug = `pool-${label.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
    // One label per profile name, each unique: a machine names a second copy of the same account with a number.
    for (const n of [...new Set(rawNames)].sort()) {
      let shown = slug;
      for (let k = 2; this.profileLabels.has(shown); k++) shown = `${slug}-${k}`;
      this.names.set(n, { raw: n, label: shown });
      this.profileLabels.set(shown, n);
    }
  }

  get active(): boolean { return this.emails.size > 0 || this.names.size > 0; }
  email<T extends string | undefined | null>(raw: T): T {
    return (raw ? (this.emails.get(raw.trim().toLowerCase())?.label ?? raw) : raw) as T;
  }
  name<T extends string | undefined | null>(raw: T): T {
    return (raw ? (this.names.get(raw)?.label ?? raw) : raw) as T;
  }
  /** The real login behind a label this viewer was shown, or the value itself. */
  unEmail<T extends string | undefined>(shown: T): T {
    return (shown ? (this.labels.get(shown.trim().toLowerCase()) || shown) : shown) as T;
  }
  unName<T extends string | undefined>(shown: T): T {
    return (shown ? (this.profileLabels.get(shown) || shown) : shown) as T;
  }
  profile<P extends Pooled>(p: P): P {
    if (!this.active || !p.pool_share_id) return p;
    return { ...p, ...(p.email ? { email: this.email(p.email) } : {}), ...(p.name ? { name: this.name(p.name) } : {}) };
  }
  /** A recovery decision as stored, with its logins and profile names as this viewer may read them. */
  decision<D extends { target_email?: string; target_name?: string; from_email?: string } | undefined | null>(d: D): D {
    if (!d || !this.active) return d;
    return { ...d, target_email: this.email(d.target_email), target_name: this.name(d.target_name), from_email: this.email(d.from_email) };
  }
}

/** The masks for one viewer over the machines they draw on: one label per sharer who hides the login of a copy the
 *  viewer holds. The numbering reads every machine's copies together, so it is the same on each of them. */
export async function poolMasks(ctx: Ctx, viewerId: Id<"users"> | null, devices: readonly Pick<Doc<"devices">, "cc_accounts">[]): Promise<PoolMasks> {
  const masks = new PoolMasks();
  const copies: Array<{ shareId: string; name: string; email?: string }> = [];
  for (const d of devices) for (const p of d.cc_accounts?.profiles ?? []) if (p.pool_share_id) copies.push({ shareId: p.pool_share_id, name: p.name, email: p.email });
  if (!copies.length || !viewerId) return masks;
  const namer = namerFor(ctx, viewerId);
  const shares = new Map<string, { email: string; label: string }>();
  for (const id of new Set(copies.map((c) => c.shareId))) {
    const share = await ctx.db.get(id as Id<"account_shares">).catch(() => null);
    if (!share || String(share.user_id) === String(viewerId)) continue;
    const sharer = await ctx.db.get(share.user_id);
    const label = await loginFor(namer, share.email, sharer);
    if (label !== share.email) shares.set(id, { email: share.email, label });
  }
  const count = new Map<string, number>();
  for (const [id, share] of [...shares].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const n = (count.get(share.label) ?? 0) + 1;
    count.set(share.label, n);
    const label = n === 1 ? share.label : `${share.label} ${n}`;
    masks.add(share.email, copies.filter((c) => c.shareId === id).map((c) => c.name), label);
  }
  return masks;
}

/** The account a run reports is the login of the machine that ran it, often an address. It goes to the person whose
 *  machine it was and to nobody else, who read "the <machine> account" instead. */
export async function accountOfRunFor(ctx: Ctx, viewerId: Id<"users"> | null): Promise<(run: { account?: string | null; claim_device?: string | null }) => string | null> {
  const mine = new Set<string>();
  if (viewerId) for (const d of await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", viewerId)).collect()) mine.add(d.device_id);
  return (run) => (!run.account ? null : run.claim_device && mine.has(run.claim_device) ? run.account : `the ${run.claim_device ?? "runner"} account`);
}
