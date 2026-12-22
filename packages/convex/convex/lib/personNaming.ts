// How a person is named to another viewer, and whether their email goes with
// them: the one place the server asks. A leaf, so any function module can use it.
//
// A person may keep their email to themselves (users.hide_email, off when
// absent). For one who does, nobody else is sent the email or the part before
// the @, except the admins of a team on that team's own page, who need it to
// manage members, invites and billing. The viewer says which of these they
// are. Matching on an email (invites, work-domain join, Slack, decision
// audiences) stays on the server and reads the row directly; this is for what
// a query RETURNS. `emailLeaks.guard.test.ts` fails a query that returns
// another person's email without going through it.
//
// A person who has not hidden theirs reads exactly as before: a name, then
// their GitHub username, then the address. Hiding only removes that last step.

type PersonRow = {
  _id?: unknown;
  name?: string | null;
  email?: string | null;
  github_username?: string | null;
  hide_email?: boolean | null;
} | null | undefined;

/** Who is reading. `userId` is the signed-in person (unresolved matches nobody).
 *  `teamAdminPage` is set only by a query that has proved the reader is an admin
 *  of the team it lists and is serving that team's own page (see adminPageViewer). */
export type EmailViewer = { userId?: unknown; teamAdminPage?: boolean } | null | undefined;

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

/** The person's email as this viewer may read it, or null. A person who hides it
 *  keeps it from everybody but themselves and a team admin on the team page. */
export function emailFor(person: PersonRow, viewer: EmailViewer): string | null {
  const email = person?.email?.trim();
  if (!email) return null;
  if (!emailHidden(person)) return email;
  return isSelf(person, viewer) || viewer?.teamAdminPage === true ? email : null;
}

/** How a person is named to this viewer: their display name, then their GitHub
 *  username, then their email when the viewer may have it, else "Teammate".
 *  Never builds the part before the @. */
export function personNameFor(person: PersonRow, viewer: EmailViewer): string {
  return person?.name?.trim() || person?.github_username || emailFor(person, viewer) || NEUTRAL_TEAMMATE;
}

/** The viewer for a team's own page: set `teamAdminPage` only when the reader is
 *  an admin of that team. Reads one membership. */
export async function adminPageViewer(
  ctx: { db: any },
  userId: { toString(): string } | null | undefined,
  teamId: unknown,
): Promise<EmailViewer> {
  if (!userId || !teamId) return { userId };
  const membership = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .first();
  return { userId, teamAdminPage: membership?.role === "admin" };
}
