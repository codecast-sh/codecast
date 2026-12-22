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
// State of the rollout: the setting is stored and this helper honors it. Most
// queries do not go through it yet (they still read the address off the row, and
// each is listed in `emailLeaks.guard.test.ts`), so the setting has no effect on
// them until the surfaces follow in the next PR. Matching on an email (invites,
// work-domain join, Slack, decision audiences) stays on the server and reads the
// row directly; this is for what a query RETURNS.

type PersonRow = {
  _id?: unknown;
  name?: string | null;
  email?: string | null;
  github_username?: string | null;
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
 *  and for the person themselves, whose own name is theirs to read whatever the row holds. */
export function personNameFor(person: PersonRow, viewer: EmailViewer): string {
  const address = emailFor(person, viewer);
  const name = person?.name?.trim();
  const shown = name && (address || isSelf(person, viewer) || !ADDRESS.test(name)) ? name : undefined;
  return shown || person?.github_username || address || NEUTRAL_TEAMMATE;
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
