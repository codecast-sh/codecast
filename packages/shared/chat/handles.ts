// The mention-handle vocabulary — the ONE definition of which "@word"s address
// which people. The server resolves mentions with these rules (convex/chatText
// re-exports this module), and both clients build their completion strips from
// the same functions, so a handle a composer offers is always a handle a send
// will resolve. Two implementations of this is how completion starts inserting
// mentions that silently fail to notify.

/** How many distinct mentions one message may carry. */
export const MAX_MENTIONS = 20;

// Boundary-aware: "@" glued to a word or a path segment is not a mention.
const MENTION_RE = /(?:^|[^\w/])@([A-Za-z0-9][A-Za-z0-9_-]{0,38})/g;

export function extractMentionHandles(content: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(MENTION_RE)) {
    const handle = match[1].toLowerCase();
    if (handle === "here" || handle === "channel" || handle === "everyone") continue;
    if (seen.has(handle)) continue;
    seen.add(handle);
    out.push(handle);
    if (out.length >= MAX_MENTIONS) break;
  }
  return out;
}

export function mentionsHere(content: string): boolean {
  return /(?:^|[^\w/])@here\b/i.test(content);
}

// Bots are addressed by their display name (an anchor's name is set by a team
// admin, so it is not a handle an ordinary member can squat). Humans are never
// matched on their display name — that IS user-editable, and matching it would
// let anyone rename themselves to intercept a teammate's mentions.
export function botHandle(name: string | undefined): string | null {
  if (!name) return null;
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "");
  return slug.length > 0 ? slug : null;
}

export function emailLocalHandle(email: string | undefined): string | null {
  const local = email?.split("@")[0]?.toLowerCase();
  return local && /^[a-z0-9_-]+$/.test(local) ? local : null;
}

type HandleMember = { _id?: unknown; github_username?: string | null; email?: string | null; name?: string | null; is_bot?: boolean; hide_email?: boolean | null };

/** The last six characters of a person's id, the part of a hidden handle that finds them. */
function idTail(id: unknown): string {
  return String(id ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(-6);
}

/** What a person who hides their address and has no GitHub login answers to: their name, then the end of their id
 *  (`mia-k7x2pq`). A name that is an address, or none, reads `person-k7x2pq`. The name is decoration, the id decides. */
export function hiddenHandle(member: HandleMember): string | null {
  const tail = idTail(member._id);
  if (!tail) return null;
  const name = member.name?.trim() ?? "";
  const slug = name.includes("@") ? "" : name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return `${slug || "person"}-${tail}`;
}

/** The handle a roster member answers to, by the same priority the server
 *  resolves them: github username for humans, then for a person who hides their
 *  address a name and the end of their id, else the email local part,
 *  display-name slug for bots. Null for a member no handle can reach. */
export function memberHandle(member: HandleMember): string | null {
  if (member.is_bot) return botHandle(member.name ?? undefined);
  // The part before the @ is the address spelled in pieces: a person who hides theirs answers to a GitHub login, or to the end of their id.
  return member.github_username?.toLowerCase() || (member.hide_email ? hiddenHandle(member) : emailLocalHandle(member.email ?? undefined));
}

/** One handle read against one roster, to at most one member: the whole hidden
 *  handle of a person who hides their address (it holds the end of their id, so
 *  nobody else's login or address can spell it by chance), then a GitHub login,
 *  then an email local part, then only the end of the id of such a person (their
 *  name changed), then a bot's name, and only when exactly one member matches at
 *  that level. An ambiguous handle resolves to nobody rather than to a guess. */
export function matchHandle<T extends HandleMember>(roster: readonly T[], rawHandle: string): T | null {
  const handle = rawHandle.replace(/^@/, "").toLowerCase();
  const suffix = /-([a-z0-9]{6})$/.exec(handle)?.[1];
  const byHidden = suffix ? roster.filter((u) => !u.is_bot && !!u.hide_email && !u.github_username && idTail(u._id) === suffix) : [];
  const exact = byHidden.filter((u) => hiddenHandle(u) === handle);
  if (exact.length) return exact.length === 1 && byHidden.length === 1 ? exact[0] : null;
  const byGithub = roster.filter((u) => !u.is_bot && u.github_username?.toLowerCase() === handle);
  const byEmail = roster.filter((u) => !u.is_bot && !u.hide_email && emailLocalHandle(u.email ?? undefined) === handle);
  const byBot = roster.filter((u) => u.is_bot && botHandle(u.name ?? undefined) === handle);
  return byGithub.length === 1 ? byGithub[0]
    : byGithub.length === 0 && byEmail.length === 1 ? byEmail[0]
    : byGithub.length === 0 && byEmail.length === 0 && byHidden.length === 1 ? byHidden[0]
    : byGithub.length === 0 && byEmail.length === 0 && byHidden.length === 0 && byBot.length === 1 ? byBot[0]
    : null;
}
