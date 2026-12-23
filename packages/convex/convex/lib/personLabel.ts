// How a person reads on a call surface, in two audiences.
//
// A TEAMMATE is named through `personNamer` (lib/personNaming), which proves the
// reader shares a team with the person. Somebody OUTSIDE the
// team (a guest holding a link, which anybody it was forwarded to may hold)
// sees a name the person chose to show, and never an address: an email on a
// page anybody can open is a gift to whoever harvests them. A leaf module, so
// any function module can use it without pulling another's graph.

import { publicPersonName } from "./personNaming";

export { publicPersonName };

type PersonRow = {
  name?: string | null;
  email?: string | null;
  alternate_emails?: string[] | null;
  hide_email?: boolean | null;
  github_username?: string | null;
  image?: string | null;
  github_avatar_url?: string | null;
} | null | undefined;

/** The name somebody outside the team sees for a person, or null when they have shown none. */
export function publicPersonName(u: PersonRow): string | null {
  const name = u?.name?.trim();
  return (name && !/[^\s@]+@[^\s@]+/.test(name) ? name : null) || u?.github_username || null;
}

/** A teammate as somebody outside the team sees them: a chosen name only. */
export function publicPersonLabel(u: PersonRow): string {
  return publicPersonName(u) ?? "A teammate";
}

/** Their picture, from whichever source they have one. */
export function personImage(u: PersonRow): string | null {
  return u?.image ?? u?.github_avatar_url ?? null;
}
