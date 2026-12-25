/** How a profile is shown to the person at the keyboard. A pooled copy is a teammate's account, and the login it signs
 *  in with is theirs to show. When the sharer hides it the row drops the login and any name made from it
 *  (`pool-mia.cole`, `pool-mia.colework`) and goes by the label the server made for the copy, the same one the web shows.
 *  A copy whose sharer hides nothing reads as it always did. Local to display: lookups, switching and the heartbeat keep
 *  the real name and address, since this machine runs the account. */
type Pooled = { name: string; email?: string | null; pool_share_id?: string; pool_contributor?: string; pool_hidden?: boolean; pool_label?: string };

export function poolShown<T extends Pooled>(p: T): { name: string; email: string | undefined } {
  // A copy installed before the server said (`pool_hidden` unknown) is treated as hidden until the next pass says otherwise.
  if (!p.pool_share_id || p.pool_hidden === false) return { name: p.name, email: p.email ?? undefined };
  if (p.pool_label) return { name: p.pool_label, email: undefined };
  const by = p.pool_contributor && !p.pool_contributor.includes("@") ? p.pool_contributor : "a teammate";
  return { name: `shared by ${by} (${p.pool_share_id.slice(-6)})`, email: undefined };
}

/** The saved profile a person means by a name they read in a listing: a real profile name always wins, else the label
 *  of the one hidden copy that carries it. A name that fits none is left as typed, for the lookup to refuse. */
export function poolRealName(profiles: ReadonlyArray<Pooled>, typed: string): string {
  if (profiles.some((p) => p.name === typed)) return typed;
  const hits = profiles.filter((p) => p.pool_share_id && poolShown(p).name === typed);
  return hits.length === 1 ? hits[0].name : typed;
}

/** What a command that takes a profile name works with: the real name, how to show it, and whether its login is hidden. */
export function poolPick(profiles: ReadonlyArray<Pooled>, typed: string): { name: string; shown: string; hidden: boolean } {
  const name = poolRealName(profiles, typed);
  const p = profiles.find((x) => x.name === name);
  return { name, shown: p ? poolShown(p).name : name, hidden: !!p?.pool_share_id && p.pool_hidden !== false };
}

/** A message that may name a hidden copy by its real profile name or its login, as the person may read it. */
export function poolMask(profiles: ReadonlyArray<Pooled>, text: string): string {
  let out = text;
  for (const p of profiles) {
    if (!p.pool_share_id || p.pool_hidden === false) continue;
    const label = poolShown(p).name;
    for (const secret of [p.email, p.name]) if (secret) out = out.split(secret).join(label);
  }
  return out;
}
