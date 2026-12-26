// How a person reads on a call surface, in two audiences.
//
// A TEAMMATE is named through `personNamer` (lib/personNaming), which proves the
// reader shares a team with the person. Somebody OUTSIDE the
// team (a guest holding a link, which anybody it was forwarded to may hold)
// sees a name the person chose to show, and never an address: an email on a
// page anybody can open is a gift to whoever harvests them. A leaf module, so
// any function module can use it without pulling another's graph.

export { publicPersonLabel, publicPersonName } from "./personNaming";

type PersonRow = { image?: string | null; github_avatar_url?: string | null } | null | undefined;

/** Their picture, from whichever source they have one. */
export function personImage(u: PersonRow): string | null {
  return u?.image ?? u?.github_avatar_url ?? null;
}
