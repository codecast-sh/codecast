// How a person is named to another viewer, and whether their email goes with
// them: the one place the server asks. A leaf, so any function module can use it.
//
// THE RULE: an address is returned only to the person themselves, to a viewer a
// query has proved is a member of a team and only for a person who is a member of
// that same team (the proof), and to a team admin on that team's own page, again
// only for a member of that team. Anyone else, a signed-out or unresolved viewer,
// a stranger, a former member, a guest or an owner from another team included, is
// never given an address and is named without one. A person who hides theirs
// (users.hide_email) is further kept from teammates, so only themselves and a team
// admin on the team page read it. A person who has not hidden theirs reads to a
// teammate as before: a name, then their GitHub username, then the address, then
// "Teammate". The part before the @ is never built.
//
// Every query that returns or stores a person's name or address goes through this
// file (`emailLeaks.guard.test.ts` fails on one that does not). Matching on an
// email (invites, work-domain join, Slack, decision audiences) stays on the
// server and reads the row directly; this is for what a query RETURNS or STORES.
// A label written onto a row (a notification title, a comment's author) is named
// for no viewer (`personNameFor(user, null)`): it is read later by people nobody
// has proved yet, so it never holds the address of a person who hides theirs. A
// person who hides nothing is named in it as they were before the setting existed.
// Where main wrote only the part before the @, or the text leaves the team (GitHub, Slack,
// an invite), the name is `publicPersonName(user) ?? <the old word>`: a chosen name or a GitHub
// login, never an address or a part of one (personNameNull.guard.test.ts lists the rest).

type PersonRow = {
  _id?: unknown;
  name?: string | null;
  email?: string | null;
  github_username?: string | null;
  alternate_emails?: string[] | null;
  hide_email?: boolean | null;
} | null | undefined;

declare const proofBrand: unique symbol;
/** What a query holds after it proved the reader is on a team: the ids of that
 *  team's members, and whether the reader is an admin serving that team's page.
 *  Only `teamViewer` and `adminPageViewer` can make one. The contents sit in a
 *  module-private map keyed by this object, so a copy (`{ ...proof }`), a
 *  hand-written object or a value from JSON is in no map and proves nothing. */
export type TeamProof = { readonly [proofBrand]: true };

type ProofData = { reader: string; members: ReadonlySet<string>; adminPage: boolean };
const PROOFS = new WeakMap<object, ProofData>();

/** The one place a proof is made: from the member ids of one team, for one reader.
 *  Not exported. */
function makeProof(reader: unknown, memberIds: Iterable<unknown>, adminPage: boolean): TeamProof {
  const proof = Object.freeze({}) as TeamProof;
  PROOFS.set(proof, { reader: String(reader), members: new Set([...memberIds].map(String)), adminPage });
  return proof;
}

/** Who is reading. `userId` is the signed-in person (unresolved matches nobody).
 *  `proof` comes only from `teamViewer` or `adminPageViewer`, which prove the
 *  reader is a member (an admin, for the page) of one team and carry that team's
 *  member ids. A viewer with no proof, or none at all, is no one's teammate and is
 *  never given an address. */
export type EmailViewer = { userId?: unknown; proof?: TeamProof } | null | undefined;

/** The neutral name for a person who has shown none and whose email is not for this viewer. */
export const NEUTRAL_TEAMMATE = "Teammate";

/** Whether this person keeps their email to themselves. */
export function emailHidden(person: PersonRow): boolean {
  return person?.hide_email === true;
}

function isSelf(person: PersonRow, viewer: EmailViewer): boolean {
  const id = person?._id;
  const me = viewer?.userId;
  return id != null && me != null && String(id) === String(me);
}

/** The proof this viewer holds, if it is a real one made for this very reader. */
function proofOf(viewer: EmailViewer): ProofData | null {
  const proof = viewer?.proof;
  if (!proof || typeof proof !== "object") return null;
  const data = PROOFS.get(proof);
  return data && viewer?.userId != null && data.reader === String(viewer.userId) ? data : null;
}

/** The person's email as this viewer may read it, or null: themselves, a member
 *  of the proved team reading a member of that team (a teammate who has not hidden
 *  it), or an admin on that team's page reading a member of it. Nobody else, a
 *  null viewer and a person outside the proved team included. */
export function emailFor(person: PersonRow, viewer: EmailViewer): string | null {
  const email = person?.email?.trim();
  if (!email) return null;
  if (isSelf(person, viewer)) return email;
  const proof = proofOf(viewer);
  if (!proof || person?._id == null || !proof.members.has(String(person._id))) return null;
  return proof.adminPage || !emailHidden(person) ? email : null;
}

// A display name that is itself an address (the sign-in fills it in) is no name for a
// viewer who may not read the address, the way publicStoredAuthor treats it.
const ADDRESS = /[^\s@]+@[^\s@]+/;

/** How a person is named to this viewer: their display name, then their GitHub
 *  username, then their email when `emailFor` gives it to this viewer, else
 *  "Teammate". Never builds the part before the @, and never returns an address
 *  to a viewer who is not on a team with the person. A display name that is an
 *  address counts as a name only for a viewer `emailFor` gives the address to,
 *  and for the person themselves, whose own name is theirs to read whatever the row holds.
 *  With no viewer (text stored for nobody in particular) a person who hides nothing is named as they were before the
 *  setting existed, address included: only a person who hides theirs reads as "Teammate". */
export function personNameFor(person: PersonRow, viewer: EmailViewer): string {
  const address = emailFor(person, viewer);
  const open = viewer == null && !emailHidden(person);
  const name = person?.name?.trim();
  const shown = name && (address || open || isSelf(person, viewer) || !ADDRESS.test(name)) ? name : undefined;
  return shown || person?.github_username || address || (open ? person?.email?.trim() : undefined) || NEUTRAL_TEAMMATE;
}

/** Whether a text holds an address: it has the shape of one (a full-width @ folded), or it is one of this person's own spaced out. */
const holdsAddress = (person: PersonRow, text: string): boolean => {
  const folded = foldedText(text);
  const closed = folded.replace(/\s+/g, "");
  return ADDRESS.test(folded) || [person?.email, ...(person?.alternate_emails ?? [])].some((a) => !!a?.trim() && closed.includes(a.trim().toLowerCase()));
};

/** The note a run keeps, and copies to its task, its deploy and the question it withdraws, when a person stops it. */
const STOPPED_BY = "Cancelled by user";
/** The same note with a name in it, wherever it stands in a text. A name may hold one pair of brackets of its own. */
const STOPPED_BY_NAME = /Cancelled by user \(((?:[^()]|\([^()]*\))*)\)/g;
/** One word with a dot, a plus, an underscore or a digit in it, the way the part before an @ is written (`mia.cole`). */
const LOGIN_WORD = /^[^\s@]*[._+\d][^\s@]*$/;

/** Whether a text reads as an address on its own, with nobody at hand to compare it to: the shape of one, spaced out or not, or a
 *  login. `Mia`, `Mia Cole` and `Mia @ Acme` do not. */
const readsAsAddress = (text: string): boolean => {
  const folded = foldedText(text).trim();
  return ADDRESS.test(folded) || /[^@]@[^@]+\.[^@.]/.test(folded.replace(/\s+/g, "")) || LOGIN_WORD.test(folded.replace(/^@|@$/g, ""));
};

/** The note of a run this person stops: with their name, unless it spells an address of theirs. */
export function stoppedByNote(person: PersonRow): string {
  const name = person?.name?.trim();
  return name && !spellsAddress(person, name) && !readsAsAddress(name) ? `${STOPPED_BY} (${name})` : STOPPED_BY;
}

/** A stored text as anybody reads it: a stop note written with a name that is an address loses the name. The note says only the
 *  name, not whose it is, so this goes by the text alone and holds for every reader. All other words stay as written. */
export function readStopNote<T extends string | null | undefined>(text: T): T {
  if (!text?.includes(`${STOPPED_BY} (`)) return text;
  return text.replace(STOPPED_BY_NAME, (note, name: string) => (readsAsAddress(name) ? STOPPED_BY : note)) as T;
}

const STOP_NOTE_FIELDS = ["fail_reason", "execution_concerns", "withdrawn_reason"] as const;

/** A run, a task or a decision on its way to a reader, with `readStopNote` over the fields that keep the note. The same row when
 *  there is nothing to change. For reading only: what compares a task's note with its run's compares the stored words. */
export function withStopNotes<T extends Record<string, any>>(row: T): T {
  let read = row;
  for (const field of STOP_NOTE_FIELDS) {
    const text = readStopNote(row[field]);
    if (text !== row[field]) read = { ...read, [field]: text };
  }
  return read;
}

/** The name somebody outside the team sees for a person, or null when they have shown none: a name they chose, then
 *  their GitHub username. The one copy: sendAttribution re-exports it. */
export function publicPersonName(u: PersonRow): string | null {
  const name = u?.name?.trim();
  // Nothing but an @ or characters nobody sees (a lone @, a zero-width space) is no name.
  return (name && foldedText(name).replace(/[\s@]/g, "") && !holdsAddress(u, name) ? name : null) || u?.github_username || null;
}

/** A teammate as somebody outside the team sees them: a chosen name only. */
export function publicPersonLabel(u: PersonRow): string {
  return publicPersonName(u) ?? "A teammate";
}

/** What a page showed before the setting existed (`before`) for a person who hides nothing: their name, or a part of their
 *  address when this reader may read it. Else the name the namer gives. */
export async function beforeOrNamed(namer: Namer, person: PersonRow, before: string | null | undefined): Promise<string> {
  return person && !emailHidden(person) && before && (before === person.name || (await namer.address(person)) != null) ? before : namer.name(person);
}

async function membershipOf(ctx: { db: any }, userId: { toString(): string }, teamId: unknown) {
  return ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .first();
}

async function rosterOf(ctx: { db: any }, teamId: unknown): Promise<unknown[]> {
  const rows = await ctx.db
    .query("team_memberships")
    .withIndex("by_team_id", (q: any) => q.eq("team_id", teamId))
    .collect();
  return rows.map((m: any) => m.user_id);
}

/** The viewer for a query that lists a team's people: a proof only when the
 *  reader is a member of that team, carrying that team's member ids. Reads the
 *  reader's membership and, for a member, the roster once. */
export async function teamViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  if (!(await membershipOf(ctx, userId, teamId))) return { userId };
  return { userId, proof: makeProof(userId, await rosterOf(ctx, teamId), false) };
}

/** The viewer for a team's own page: a proof for a member, and an admin proof
 *  only when the reader is an admin of that team. It opens a hidden address only
 *  for a member of that same team. Reads the reader's membership and, for a
 *  member, the roster once. */
export async function adminPageViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  const membership = await membershipOf(ctx, userId, teamId);
  if (!membership) return { userId };
  return { userId, proof: makeProof(userId, await rosterOf(ctx, teamId), membership.role === "admin") };
}

/** The viewer for a query that has already read a team's membership rows (the roster it lists): a proof only when
 *  every row is of that one team and the reader is among them, carrying those rows' people. Reads nothing. */
export function rosterViewer(
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
  memberships: ReadonlyArray<{ user_id: unknown; team_id: unknown }>,
): EmailViewer {
  if (!userId || !teamId) return { userId };
  const team = String(teamId);
  if (!memberships.every((m) => String(m.team_id) === team)) return { userId };
  if (!memberships.some((m) => String(m.user_id) === String(userId))) return { userId };
  return { userId, proof: makeProof(userId, memberships.map((m) => m.user_id), false) };
}

/** The viewer for an admin's list of the people who asked to join their team. They are on no roster yet, so the proof
 *  holds the people on the pending requests it is given, and only when the reader is an admin of that team and every
 *  row is a pending request of that team. Never the admin flag: a person who hides their address stays hidden here.
 *  Reads the reader's membership. */
export async function joinRequestViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
  requests: ReadonlyArray<{ team_id: unknown; user_id: unknown; status?: unknown }>,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  const membership = await membershipOf(ctx, userId, teamId);
  if (membership?.role !== "admin") return { userId };
  if (!requests.every((r) => String(r.team_id) === String(teamId) && r.status === "pending")) return { userId };
  return { userId, proof: makeProof(userId, requests.map((r) => r.user_id), false) };
}

/** The viewer for what a team's read key returns. The key has no signed-in reader: its reader is the key itself
 *  (a name no person's id can be), and the proof holds the team's current members and never the admin flag, so it
 *  gives an address for a member who shows theirs and never for one who hides it. Reads the roster once. */
export async function teamKeyViewer(ctx: { db: any }, teamId: unknown): Promise<EmailViewer> {
  const reader = `team-read-key:${String(teamId)}`;
  return { userId: reader, proof: makeProof(reader, await rosterOf(ctx, teamId), false) };
}

export type Namer = {
  /** The person's name for this reader, an address included only as `emailFor` allows. */
  name(person: PersonRow): Promise<string>;
  /** The person's address for this reader, or null. */
  address(person: PersonRow): Promise<string | null>;
  /** The viewer to hand to `emailFor` / `personNameFor` for this person. */
  viewer(person: PersonRow): Promise<EmailViewer>;
};

async function teamIdsOf(ctx: { db: any }, userId: unknown): Promise<Set<string>> {
  const rows = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return new Set(rows.map((m: any) => String(m.team_id)));
}

/** How many people are proved one by one before the reader's teams are read as rosters. */
const PROVE_ONE_BY_ONE = 3;

/** A reader for a query that names people it has not tied to one team: each
 *  person is proved on a team with the reader, and the answers are kept for
 *  the call. A reader with no id shares a team with nobody. A person who shows
 *  a name or a GitHub username needs no proof to be named, so that case reads
 *  nothing. The reader's teams are read once. The first few people are proved
 *  with their own memberships, and past that each of the reader's teams is
 *  read once as a roster, so a list of forty people costs the same as a list
 *  of four. */
export function personNamer(ctx: { db: any }, userId: unknown): Namer {
  let mine: Promise<Set<string>> | undefined;
  let roster: Promise<Set<string>> | undefined;
  let proved = 0;
  // For each person asked about: the people the reader is proved to share a team with that this answer stands for, or null.
  const shared = new Map<string, Promise<ReadonlySet<string> | null>>();
  const rosterOfMyTeams = (): Promise<Set<string>> => (roster ??= (async () => {
    const teams = await (mine ??= teamIdsOf(ctx, userId));
    const people = new Set<string>();
    for (const rows of await Promise.all([...teams].map((t) => ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", t)).collect()))) {
      for (const m of rows) people.add(String(m.user_id));
    }
    return people;
  })());
  const provedWith = (person: PersonRow): Promise<ReadonlySet<string> | null> => {
    const id = person?._id;
    if (userId == null || id == null) return Promise.resolve(null);
    const key = String(id);
    let known = shared.get(key);
    if (!known) {
      const oneByOne = proved++ < PROVE_ONE_BY_ONE;
      known = (async () => {
        if (!oneByOne) {
          const people = await rosterOfMyTeams();
          return people.has(key) ? people : null;
        }
        mine ??= teamIdsOf(ctx, userId);
        const [a, b] = await Promise.all([mine, teamIdsOf(ctx, id)]);
        for (const t of b) if (a.has(t)) return new Set([key]);
        return null;
      })();
      shared.set(key, known);
    }
    return known;
  };
  // The proof is made here, from the people this namer really proved: the one person, or the rosters it read.
  const viewer = async (person: PersonRow): Promise<EmailViewer> => {
    const people = await provedWith(person);
    return people ? { userId, proof: makeProof(userId, people, false) } : { userId };
  };
  return {
    viewer,
    async address(person) {
      if (!person?.email?.trim()) return null;
      return emailFor(person, isSelf(person, { userId }) ? { userId } : await viewer(person));
    },
    async name(person) {
      // A name that is an address is no name: the viewer decides it like the address itself (personNameFor).
      const name = person?.name?.trim();
      if (name && !ADDRESS.test(name)) return name;
      if (!name && person?.github_username) return person.github_username;
      return personNameFor(person, name || person?.email?.trim() ? await viewer(person) : null);
    },
  };
}

const namersByRequest = new WeakMap<object, Map<string, Namer>>();

/** `personNamer`, kept for the request (one per `ctx.db` and reader), so a query that names people in several
 *  places reads the reader's teams once. */
export function namerFor(ctx: { db: any }, userId: unknown): Namer {
  let byReader = namersByRequest.get(ctx.db);
  if (!byReader) namersByRequest.set(ctx.db, (byReader = new Map()));
  const key = userId == null ? "" : String(userId);
  let namer = byReader.get(key);
  if (!namer) byReader.set(key, (namer = personNamer(ctx, userId)));
  return namer;
}

// The namer an inbox recompute names people with, kept in this file so the hot entries load one file for naming.
// `stampInboxViewerFields` is handed only the memoized `getDoc` of the call, so that function carries the ctx it
// reads through (`withCtx`), and the namer is kept per function and per viewer. A getDoc that carries no ctx names
// people as a viewer proved on no team would be named: never by address.
export type MemoGet = ((id: any) => Promise<any>) & { ctx?: { db: any } };

/** Tag a memoized get with the ctx it reads through. */
export function withCtx<F extends (id: any) => Promise<any>>(get: F, ctx: { db: any }): F & { ctx: { db: any } } {
  return Object.assign(get, { ctx });
}

const namers = new WeakMap<object, Map<string, Namer>>();

/** The namer for this call's reads and this viewer. */
export function inboxNamer(getDoc: MemoGet, viewerId: unknown): Namer {
  const byViewer = namers.get(getDoc) ?? new Map<string, Namer>();
  namers.set(getDoc, byViewer);
  const key = String(viewerId);
  let namer = byViewer.get(key);
  if (!namer) {
    namer = personNamer(getDoc.ctx ?? { db: { query: () => ({ withIndex: () => ({ collect: async () => [] }) }) } }, viewerId);
    byViewer.set(key, namer);
  }
  return namer;
}

/** The first of these people whose name, or whose address this reader may read, holds the text. An address the
 *  reader may not read never matches, so a search cannot find a hidden one. */
export async function findMemberByName<U extends { name?: string | null }>(namer: Namer, users: U[], needleLower: string): Promise<U | undefined> {
  for (const u of users) {
    if ((u.name?.toLowerCase() || "").includes(needleLower)) return u;
    // Only a person whose raw address holds the text is looked up (one membership read each, none for the rest).
    if (!(((u as any).email as string | undefined)?.toLowerCase() || "").includes(needleLower)) continue;
    if (((await namer.address(u as any))?.toLowerCase() || "").includes(needleLower)) return u;
  }
  return undefined;
}

// An address a row kept from when it was written, read again now: whoever hides theirs today is not read, so a
// comment stored before the setting was turned on stops giving the address out. The person themselves still reads it.

/** The people among `userIds` who hide their address now (one read each). */
export async function hidingNow(ctx: { db: any }, userIds: Iterable<unknown>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of new Set([...userIds].filter(Boolean).map(String))) if (emailHidden(await ctx.db.get(id))) out.add(id);
  return out;
}

/**
 * The addresses among `emails` that belong to an account which hides it now. An address is looked up as the primary
 * address of an account, as written and in lower case, by index. Another address of an account
 * (users.alternate_emails) and a primary written in mixed case have no index, so they are not found here: a caller
 * whose rows know their author reads that author's setting (`hidingNow`) instead, and a row that does not is
 * recorded without the address when its reader hides it (artifacts.recordView).
 */
export async function hidingAddresses(ctx: { db: any }, emails: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const email of new Set(emails)) {
    const lower = email.trim().toLowerCase();
    for (const spelling of new Set([email, lower])) {
      const owner = await ctx.db.query("users").withIndex("email", (q: any) => q.eq("email", spelling)).first();
      if (owner) { if (emailHidden(owner)) out.add(email); break; }
    }
  }
  return out;
}

/** Every address, lower case, that a person in `roster` who hides theirs holds: the primary and the alternates they proved.
 *  `except` is a reader who may read their own. */
export function hiddenAddressesOf(roster: Iterable<PersonRow & { _id?: unknown }>, except?: unknown): Set<string> {
  const out = new Set<string>();
  for (const p of roster) {
    if (!p || !emailHidden(p) || (except != null && String(p._id) === String(except))) continue;
    for (const a of [p.email, ...(p.alternate_emails ?? [])]) if (a?.trim()) out.add(a.trim().toLowerCase());
  }
  return out;
}

/** The addresses a reader may not read: those of a hider in `roster` (primary and alternates, lower case) and the primary
 *  addresses of any account that hides it among `emails`. */
export async function hiddenAmong(ctx: { db: any }, roster: Iterable<PersonRow & { _id?: unknown }>, except: unknown, emails: Iterable<string>): Promise<Set<string>> {
  const out = hiddenAddressesOf(roster, except);
  for (const e of await hidingAddresses(ctx, emails)) out.add(e.trim().toLowerCase());
  return out;
}

/** A login on a shared account (a pool share), as this reader may read it. When the sharer hides their address and the
 *  reader may not read it, every login that is an address (their own, another of theirs, a `+` alias, a work address)
 *  reads as the person's name, and so does the profile name a machine derives from their own address (the part before
 *  the @, with `pool-` or a number added). A login that is no address is left as it is. */
export async function loginFor(namer: Namer, login: string, sharer: PersonRow): Promise<string> {
  if (![sharer?.email, ...(sharer?.alternate_emails ?? [])].some(Boolean) || !spellsAddress(sharer, login, { machine: true })) return login;
  return (await namer.address(sharer)) ? login : namer.name(sharer);
}

const INVISIBLE = /[\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/g;
/** A text as it is read for an address: width and case folded, zero-width characters gone. */
export const foldedText = (text: string): string => text.normalize("NFKC").replace(INVISIBLE, "").toLowerCase();
/** A text as it is compared: width and case folded, zero-width characters and the punctuation or spaces at its edges gone. */
const plainText = (text: string): string => text.normalize("NFKC").replace(INVISIBLE, "").toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
/** The ways one text can be written: as it is, and without accents. */
const spelledAs = (text: string): string[] => {
  const plain = plainText(text);
  return plain ? [...new Set([plain, plain.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC")])] : [];
};

/** What a person writes as a name, whatever address of theirs holds the same word: a text of letters, apostrophes and hyphens
 *  in which each part (between hyphens and apostrophes) starts with a capital (`Mia`, `José`, `O'Brien`, `Anne-Marie`, `Mia 🌸`
 *  once its edges are gone), or has no capital to start with because its script has none in use (`张伟`, `გია`: Georgian has the letters of a case it
 *  does not write in).
 *  The derived form (`mia`) and any text with a dot, digit, plus, underscore or a lower-case part (`MIA.COLE`, `mia.cole`,
 *  `Mia2`, `mia-cole`) is not one. */
const isPlainName = (text: string): boolean => {
  const bare = text.normalize("NFKC").replace(INVISIBLE, "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  return /^[\p{L}\p{M}'\u2019-]+$/u.test(bare) && bare.split(/['\u2019-]/u).every((part) => part !== "" && (/^\p{Lu}/u.test(part) || /^[\p{Lo}\p{M}\p{Script=Georgian}]+$/u.test(part)));
};

/** Whether a text could spell an address of a person: it holds an @, or it is one word that is no name. A text of two words
 *  or a name is never read for the person it is said of. */
export const couldSpellAddress = (text: string | null | undefined): boolean => !!text && (text.normalize("NFKC").includes("@") || (!/\s/u.test(text.trim()) && !isPlainName(text)));

/** The one comparison of a text with a person's addresses: the text holds an @, or it is an address of theirs, the part
 *  before its @ as written, or that part before a `+` (`mia.cole+work`). Case, accents, zero-width characters and the
 *  punctuation or spaces at its edges do not tell them apart, and a `pool-` in front or a number after is how a machine
 *  derives a profile name. A name with a space in it (`Mia Cole` for `mia.cole@`) is not one: it reads as a name, and so
 *  does a name (`Mia` for `mia@`, `O'Brien`, `isPlainName`), except in a login. `machine` also compares what a machine
 *  derives from the address, the part before the @ with anything but ASCII letters, digits, dot, dash and underscore taken
 *  out (a letter with an accent is dropped, not folded) (`loginFor`, a profile name). `loginFor` reads a shared login with it and `settleName` writes a name with it. */
export function spellsAddress(person: PersonRow, text: string | null | undefined, opts: { machine?: boolean } = {}): boolean {
  if (!text) return false;
  // An @ makes an address only when it has the shape of one (`mia.cole@acme.dev`, `＠` folded), or when the text is an address of
  // theirs spaced out (`mia.cole @ acme.dev`). `Mia @ Acme`, `@mia` and `mia @` are names, but a bare @ beside the part before
  // their @ (`@mia.cole`, `mia.cole @`, `mia.cole @ acme`) still spells it: each side of the @ is read as a text of its own.
  if (foldedText(text).includes("@")) {
    return holdsAddress(person, text) || text.normalize("NFKC").split("@").some((side) => side.trim() !== "" && (spellsAddress(person, side, opts) || (/[._+\d-]/.test(side) && spellsAddress(person, side.replace(/\s+/g, ""), opts))));
  }
  if (!opts.machine && isPlainName(text)) return false;
  const shown = plainText(text);
  if (!shown) return false;
  const bare = shown.replace(/^pool-/, "");
  const spellings = new Set([shown, bare, bare.replace(/-\d+$/, "")].flatMap(spelledAs));
  return [person?.email, ...(person?.alternate_emails ?? [])].some((a) => {
    const address = a?.toLowerCase().trim();
    if (!address) return false;
    const local = address.split("@")[0];
    const forms = [local, local.split("+")[0], local.replace(/[^\p{L}\p{N}._-]/gu, ""), ...(opts.machine ? [local.replace(/[^a-z0-9._-]/g, "")] : [])];
    return forms.flatMap(spelledAs).some((w) => spellings.has(w));
  });
}

/** The one rule for the stored name of a person who hides their address: it never spells one of theirs. Every writer of
 *  `users.name`, `email`, `alternate_emails`, `github_username` or `username` calls this after its write (usersName.guard
 *  lists them), and so does a change of the setting. While hidden, a name that spells one is replaced by their GitHub
 *  username when that is clear of it, else their handle, else "Teammate", and the name it had is kept (`hidden_name`: the
 *  first one stays through later replacements). Once hiding is off the kept name is put back, unless they chose another
 *  since (the name now stored is no longer the one written here), and the kept name is gone either way. The person can
 *  write another name right after. Returns the name now stored. */
export async function settleName(ctx: { db: any }, userId: unknown): Promise<string | null> {
  const user = await ctx.db.get(userId);
  if (!user) return null;
  const held = user.hidden_name as { kept: string; written: string } | undefined;
  if (user.hide_email !== true) {
    if (!held) return user.name ?? null;
    const name = user.name === held.written ? held.kept : user.name;
    await ctx.db.patch(userId, { name, hidden_name: undefined });
    return name ?? null;
  }
  if (!spellsAddress(user, user.name)) return user.name ?? null;
  const name = [user.github_username, user.username].find((n) => n?.trim() && !spellsAddress(user, n)) ?? NEUTRAL_TEAMMATE;
  await ctx.db.patch(userId, { name, hidden_name: { kept: held && user.name === held.written ? held.kept : user.name, written: name } });
  return name;
}

/** Whether a person who hides their address may write this as a name or a handle: not one that spells an address of theirs. */
export function refusesName(person: PersonRow, text: string | null | undefined): boolean {
  return person?.hide_email === true && spellsAddress(person, text);
}

/** An address typed without signing in, kept only while no account that hides it owns it. */
export async function typedAddress(ctx: { db: any }, raw: string | undefined): Promise<string | undefined> {
  const typed = raw?.trim().toLowerCase().slice(0, 254);
  return typed && !(await hidingAddresses(ctx, [typed])).has(typed) ? typed : undefined;
}

/** What a row kept as the author's address, for a reader: nothing once the author hides it, unless the reader is the author.
 *  A row with no author id (typed without signing in) is matched by the address itself against `hidingByAddress`. */
export const keptAddress = (stored: string | null | undefined, authorId: unknown, hiding: Set<string>, readerId?: unknown, hidingByAddress?: Set<string>): string | null =>
  stored && !(authorId ? hiding.has(String(authorId)) && String(authorId) !== String(readerId) : hidingByAddress?.has(stored)) ? stored : null;
