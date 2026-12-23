// Who the author of old text reads as, now. A task comment, a project update (and a comment on it) and a plan's log line keep
// the name they were written under, which for a person who showed none was their address or the part before the @. When one is
// read, the author is named again for this reader (docs/architecture: "written before hiding was turned on"). A leaf next to
// personNaming: the people are read once per request, so a list costs one read per person and not one per row.
import { couldSpellAddress, emailHidden, foldedText, hidingAddresses, holdsAddressOf, namerFor, NEUTRAL_TEAMMATE, spellsAddress } from "./personNaming";

type Authored = { author: string; author_user_id?: any };

// Every read below is kept for the request (one `ctx.db`), the way callSpeakers keeps its own.
const kept = new WeakMap<object, Map<string, Promise<any>>>();
const once = <T>(ctx: { db: any }, key: string, read: () => Promise<T>): Promise<T> => {
  let byKey = kept.get(ctx.db);
  if (!byKey) kept.set(ctx.db, (byKey = new Map()));
  let found = byKey.get(key);
  if (!found) byKey.set(key, (found = read()));
  return found;
};

/**
 * Rows that name their author by account (a task comment, a project update or one of its comments), with the author named
 * for this reader: a person who hides their address is named the way `namerFor` names them, whatever the row was stamped with,
 * and a row stored under `unnamed` (the word a nameless author is stored under) is named from the account the same way. A person
 * who hides nothing keeps the name they had when they wrote, and a row with no account (an agent's, a system's) is left alone.
 */
export async function namedFromAccounts<T extends Authored>(ctx: { db: any }, readerId: unknown, rows: T[], unnamed?: string): Promise<T[]> {
  if (!rows.some((r) => r.author_user_id)) return rows;
  const namer = namerFor(ctx, readerId);
  return Promise.all(rows.map(async (r) => {
    if (!r.author_user_id) return r;
    const user = await once(ctx, `user:${String(r.author_user_id)}`, () => ctx.db.get(r.author_user_id));
    return user && (emailHidden(user) || (unnamed !== undefined && r.author === unnamed)) ? { ...r, author: await namer.name(user) } : r;
  }));
}

/** The people of a plan's team who hide their address, and the plan's owner when they do, read once per request. */
function hidersAround(ctx: { db: any }, plan: { user_id?: unknown; team_id?: unknown }): Promise<any[]> {
  return once(ctx, `hiders:${String(plan.team_id ?? "")}:${String(plan.user_id ?? "")}`, async () => {
    const ids = new Set<string>(plan.user_id ? [String(plan.user_id)] : []);
    if (plan.team_id) {
      const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", plan.team_id)).collect();
      for (const m of members) ids.add(String(m.user_id));
    }
    const people = await Promise.all([...ids].map((id) => once(ctx, `user:${id}`, () => ctx.db.get(id))));
    return people.filter((p) => p && emailHidden(p));
  });
}

/**
 * A plan's log lines with their stored author named for this reader (`readerId` null for a reader nobody has proved). A line
 * carries no user id, only the name its writer had, so the name is checked against the addresses of the people who hide and
 * who may be named there, the plan's owner and its team: a name that spells one of theirs (the address, the part before the @,
 * the address of an account outside the team that hides it) reads as that person's name for this reader, else as the neutral
 * word. A line whose author is a name, or no address of a person who hides, is left as it is, and a plan whose authors are
 * all names reads nothing.
 */
export async function namedPlanLines<T extends { author?: string }>(ctx: { db: any }, readerId: unknown, plan: { user_id?: unknown; team_id?: unknown }, lines: T[]): Promise<T[]> {
  if (!lines.some((l) => couldSpellAddress(l.author))) return lines;
  const hiders = await hidersAround(ctx, plan);
  const namer = namerFor(ctx, readerId);
  const named = new Map<string, Promise<string | null>>();
  const nameOf = (author: string): Promise<string | null> => {
    let found = named.get(author);
    if (!found) named.set(author, (found = (async () => {
      const closed = foldedText(author);
      const person = hiders.find((h) => (closed.includes("@") ? holdsAddressOf(h, author) : spellsAddress(h, author)));
      if (person) return namer.name(person);
      // A whole address of an account that hides it and is not on this team (a former member's).
      return /^[^\s@]+@[^\s@]+$/.test(author.trim()) && (await once(ctx, `hiding:${author.trim()}`, () => hidingAddresses(ctx, [author.trim()]))).size ? NEUTRAL_TEAMMATE : null;
    })()));
    return found;
  };
  return Promise.all(lines.map(async (l) => {
    if (!l.author || !couldSpellAddress(l.author)) return l;
    const name = await nameOf(l.author);
    return name === null ? l : { ...l, author: name };
  }));
}
