// The viewing gates on a published page, in one place.
//
// Two transports reach the same rows: the HTTP serve/comment routes and the
// public Convex mutations, which are internet-callable in their own right.
// When each transport carried its own copy of the gate, they disagreed — the
// serve route refused an expired or password-protected page while
// `artifacts.submitComments` accepted an anonymous comment on it. So the
// checks live here and both callers run the same ones.
//
// The tokens are deterministic digests rather than stored secrets: the URL
// stays a stable cache key, and changing the password rotates every `?k=`
// link that was ever handed out.
//
// A team gate (team_gate) is the one gate that is access control rather than a
// shared secret: the page belongs to a team whose policy marks its data as
// regulated, and only that team's signed-in members are handed its `m` token
// (artifacts.ownerUnlock / embedInfo), each their own, checked against their
// current membership whenever it is presented. It is checked before the others, so a
// password or email wall on top of it never opens it to anyone else.
//
// A page published with a decision card (card_gate) is shut the same way and
// opens with the same token, for the members of its card's team (lib/cardPages).
import { sha256Hex } from "./hash";

export type GatedArtifact = {
  slug: string;
  password_hash?: string | null;
  email_gate?: boolean;
  owner_key?: string | null;
  expires_at?: number | null;
  team_gate?: string | null;
  card_gate?: readonly unknown[] | null;
};

export { sha256Hex };

export async function passwordHash(password: string, slug: string): Promise<string> {
  return await sha256Hex(`${password}:${slug}`);
}

const saltedHash = async (salt: string, inner: string) => `s1.${salt}.${await sha256Hex(`${salt}:${inner}`)}`;

/** Whether `password` is the one behind a stored hash, in either form: `s1.<salt>.<digest>`, or the bare digest pages
 * kept before the salt. */
export async function passwordMatches(stored: string, password: string, slug: string): Promise<boolean> {
  const inner = await passwordHash(password, slug);
  const salt = stored.startsWith("s1.") ? stored.split(".")[1] : null;
  return stored === (salt === null ? inner : await saltedHash(salt, inner));
}

/** What a page stores for a password. The random salt is what keeps the `?k=` token (kTokenFor) from being worked out
 * from a guessed password: only /unlock, which is rate limited, can test a guess. Setting the password a page already
 * has returns `current`, so the links given out keep opening. */
export async function storedPassword(password: string, slug: string, current?: string | null): Promise<string> {
  if (current && (await passwordMatches(current, password, slug))) return current;
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return await saltedHash(salt, await passwordHash(password, slug));
}

/** Deterministic unlock token, derived from what the page stores for its password, so it
 * rotates when the password changes. Deterministic so the ?k= URL stays a
 * stable cache key. */
export async function kTokenFor(password_hash: string, slug: string): Promise<string> {
  return (await sha256Hex(`${password_hash}:${slug}`)).slice(0, 24);
}

export async function eTokenFor(owner_key: string, slug: string): Promise<string> {
  return (await sha256Hex(`${owner_key}:emailgate:${slug}`)).slice(0, 24);
}

/** What a page shut to everyone is called to a stranger: nothing, when it was closed or had a password. */
export function nameWhenShut(a: { title: string; password_hash?: string | null; team_gate?: string | null; card_gate?: readonly unknown[] | null }): string | null {
  return isMemberGated(a) || a.password_hash ? null : a.title;
}

/** Whether the page opens only for named accounts, each by their own member token: a regulated team's page, or a
 * decision card's (closed even before its card is posted, when the list is empty). */
export function isMemberGated(a: { team_gate?: string | null; card_gate?: readonly unknown[] | null }): boolean {
  return !!a.team_gate || !!a.card_gate;
}

/** Whether `key` is the page's edit link and may edit it now. A link names nobody, so while the page is member gated
 *  it edits nothing. The key is kept: a page that is opened again takes its old link back. */
export function editLinkOpens(
  a: { edit_mode?: string | null; edit_key?: string | null; team_gate?: string | null; card_gate?: readonly unknown[] | null },
  key: string | null | undefined,
): boolean {
  return a.edit_mode === "link" && !!a.edit_key && key === a.edit_key && !isMemberGated(a);
}

/** A member's token for a member-gated page: `<user id>.<digest>`. The digest
 * is keyed on owner_key (a secret the page holds), so nobody can mint one for
 * a page or a user; the user id in it is who the token was handed to, and the
 * gate re-checks that person's CURRENT membership on every use
 * (cardPages.memberGateAdmits). So a removed member's token, and any link they
 * forwarded, stops opening the page the moment they leave. A page without an
 * owner_key has no member token, and its gate stays shut. */
export async function mTokenFor(
  a: { slug: string; owner_key?: string | null; team_gate?: string | null; card_gate?: readonly unknown[] | null },
  userId: string,
): Promise<string | null> {
  if (!isMemberGated(a) || !a.owner_key) return null;
  return `${userId}.${(await sha256Hex(`${a.owner_key}:${a.team_gate ? `team:${a.team_gate}` : "card"}:${a.slug}:${userId}`)).slice(0, 24)}`;
}

/** What the holder of a decision's own reader key starts with, its card's id and version following: a key for the sessions that read
 *  the card before anyone sees it, tied to that card and to no account (cardPages.readerKeyAdmits). */
export const READER_HOLDER = "reader-";

/** Whether a presented member token is a reader key. It passes the walls behind the member gate too: the page's author
 *  sent those readers, who are handed no account's password or email key. */
export const isReaderKey = (m: string | null | undefined): boolean => !!m?.startsWith(READER_HOLDER);

/** What a reader key gets when it asks to write: it opens a page and changes nothing on it. */
export const READER_KEY_READS = "This address opens the page for reading only";

/** Who a presented member token was handed to, or null when it is not a
 * genuine token for this page. Says nothing about whether they may still
 * open it: that is a membership read the caller makes. */
export async function mTokenHolder(
  a: { slug: string; owner_key?: string | null; team_gate?: string | null; card_gate?: readonly unknown[] | null },
  m: string | null | undefined,
): Promise<string | null> {
  const dot = m ? m.indexOf(".") : -1;
  if (!m || dot <= 0) return null;
  const userId = m.slice(0, dot);
  const expected = await mTokenFor(a, userId);
  return expected !== null && expected === m ? userId : null;
}

/** The words a team-gated page shows anyone without its member token. */
export function teamGateMessage(teamName: string | null | undefined): string {
  return `This page holds ${teamName ?? "a team"}'s regulated data and opens only for its signed-in members`;
}

/** The words a closed decision page shows anyone who may not open it. */
export const CARD_GATE_MESSAGE = "This page belongs to a decision and opens only for its team members";

/** True when the artifact's own state makes it unreadable without a token.
 * The email wall counts: it is a capture step, not secrecy, but it still
 * stands between an anonymous visitor and the page. */
export function isGated(a: GatedArtifact, now = Date.now()): boolean {
  return isMemberGated(a) || !!a.password_hash || !!a.email_gate || (!!a.expires_at && now > a.expires_at);
}

export function isExpired(a: GatedArtifact, now = Date.now()): boolean {
  return !!a.expires_at && now > a.expires_at;
}

/** Null when the caller may act on the page, else the reason it cannot.
 * Order matches the serve route: expiry, team, password, then email wall. */
export async function gateFailure(
  a: GatedArtifact,
  presented: { k?: string; e?: string; m?: string; now?: number },
  // Whether the member token's holder may open the page today (owner, or a
  // current member of the gate team, or of its card's team). Required for a
  // member-gated page: without it the gate stays shut.
  admits?: (holder: string) => Promise<boolean>,
): Promise<string | null> {
  const now = presented.now ?? Date.now();
  if (isExpired(a, now)) return "This page has expired";
  if (isMemberGated(a)) {
    const holder = await mTokenHolder(a, presented.m);
    if (!holder || !admits || !(await admits(holder))) return a.team_gate ? teamGateMessage(null) : CARD_GATE_MESSAGE;
    if (isReaderKey(presented.m)) return null;
  }
  if (a.password_hash && presented.k !== (await kTokenFor(a.password_hash, a.slug))) {
    return "This page is password protected";
  }
  if (a.email_gate && a.owner_key && presented.e !== (await eTokenFor(a.owner_key, a.slug))) {
    return "This page asks viewers for their email first";
  }
  return null;
}
