// How a person is named to another viewer, and whether their email goes with
// them: the one place the server asks. A leaf, so any function module can use it.
//
// THE RULE: an address is returned only to the person themselves, to a viewer a
// query has proved is on a team with them (`sharesTeam`), and to a team admin on
// that team's own page (`teamAdminPage`, which implies sharing the team). Anyone
// else, a signed-out or unresolved viewer included, is never given an address
// and is named without one. A person who hides theirs (users.hide_email) is
// further kept from teammates, so only themselves and a team admin on the team
// page read it. A person who has not hidden theirs reads to a teammate as
// before: a name, then their GitHub username, then the address, then "Teammate".
// The part before the @ is never built.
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

/** Who is reading. `userId` is the signed-in person (unresolved matches nobody).
 *  `sharesTeam` is set only by a query that has proved the reader is a member of
 *  the team whose people it lists (see teamViewer). `teamAdminPage` is set only
 *  when it has proved the reader is an admin of that team and is serving that
 *  team's own page (see adminPageViewer). A viewer with neither, or none at all,
 *  is no one's teammate and is never given an address. */
export type EmailViewer = { userId?: unknown; sharesTeam?: boolean; teamAdminPage?: boolean } | null | undefined;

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

/** The person's email as this viewer may read it, or null: themselves, a team
 *  admin on the team page, or a teammate when they have not hidden it. Nobody
 *  else, a null viewer included. */
export function emailFor(person: PersonRow, viewer: EmailViewer): string | null {
  const email = person?.email?.trim();
  if (!email) return null;
  if (isSelf(person, viewer) || viewer?.teamAdminPage === true) return email;
  return viewer?.sharesTeam === true && !emailHidden(person) ? email : null;
}

/** How a person is named to this viewer: their display name, then their GitHub
 *  username, then their email when `emailFor` gives it to this viewer, else
 *  "Teammate". Never builds the part before the @, and never returns an address
 *  to a viewer who is not on a team with the person. */
export function personNameFor(person: PersonRow, viewer: EmailViewer): string {
  return person?.name?.trim() || person?.github_username || emailFor(person, viewer) || NEUTRAL_TEAMMATE;
}

async function membershipOf(ctx: { db: any }, userId: { toString(): string }, teamId: unknown) {
  return ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .first();
}

/** The viewer for a query that lists a team's people: `sharesTeam` only when the
 *  reader is a member of that team. Reads one membership. */
export async function teamViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  return { userId, sharesTeam: !!(await membershipOf(ctx, userId, teamId)) };
}

/** The viewer for a team's own page: `sharesTeam` for a member, and
 *  `teamAdminPage` only when the reader is an admin of that team. Reads one
 *  membership. */
export async function adminPageViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  const membership = await membershipOf(ctx, userId, teamId);
  return { userId, sharesTeam: !!membership, teamAdminPage: membership?.role === "admin" };
}
