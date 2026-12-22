/** How a profile is shown to the person at the keyboard. A pooled copy is a teammate's account, and the address it
 *  signs in with is theirs to show: the row drops it, and drops a profile name built from it (`pool-mia.cole`),
 *  naming the share by whoever shared it instead. Local to display: lookups, switching and the heartbeat keep the
 *  real name and address, since this machine runs the account. */
export function poolShown<T extends { name: string; email?: string | null; pool_share_id?: string; pool_contributor?: string }>(p: T): { name: string; email: string | undefined } {
  if (!p.pool_share_id) return { name: p.name, email: p.email ?? undefined };
  const local = (p.email ?? "").split("@")[0].toLowerCase();
  if (local && !p.name.toLowerCase().includes(local)) return { name: p.name, email: undefined };
  const by = p.pool_contributor && !p.pool_contributor.includes("@") ? p.pool_contributor : "a teammate";
  return { name: `shared by ${by} (${p.pool_share_id.slice(-6)})`, email: undefined };
}
