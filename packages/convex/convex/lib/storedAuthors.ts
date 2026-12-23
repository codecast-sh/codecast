// Who the author of old text reads as, now. A task comment, a project update (and a comment on it) and a plan's log line keep
// the name they were written under, which for a person who showed none was their address or the part before the @. When one is
// read, the author is named again for this reader (docs/architecture: "written before hiding was turned on"). A leaf next to
// personNaming: the people are read once per request, so a list costs one read per person and not one per row.
import { couldSpellAddress, emailHidden, foldedText, hidingAddresses, holdsAddressOf, namerFor, NEUTRAL_TEAMMATE, spellsAddress } from "./personNaming";

// Every read below is kept for the request (one `ctx.db`), the way callSpeakers keeps its own.
const kept = new WeakMap<object, Map<string, Promise<any>>>();
const once = <T>(ctx: { db: any }, key: string, read: () => Promise<T>): Promise<T> => {
  let byKey = kept.get(ctx.db);
  if (!byKey) kept.set(ctx.db, (byKey = new Map()));
  let found = byKey.get(key);
  if (!found) byKey.set(key, (found = read()));
  return found;
};

const userOf = (ctx: { db: any }, id: unknown) => once(ctx, `user:${String(id)}`, () => ctx.db.get(id));

/** Whose words a row may be, by account: the author it carries, else the account an update was posted from, else the people of the
 *  session it was posted from (a post from a session carries no author: whoever runs it, and whoever wrote it before a hand over). */
async function writersOf(ctx: { db: any }, row: Record<string, any>): Promise<any[]> {
  const own = row.author_user_id ?? row.user_id;
  if (own) return [await userOf(ctx, own)];
  if (!row.conversation_id) return [];
  const conversation = await once(ctx, `conversation:${String(row.conversation_id)}`, () => ctx.db.get(row.conversation_id));
  return Promise.all([...new Set([conversation?.user_id, conversation?.author_user_id].filter(Boolean))].map((id) => userOf(ctx, id)));
}

/** A whole address, nothing else. */
const isWholeAddress = (text: string): boolean => /^[^\s@]+@[^\s@]+$/.test(text.trim());
/** The neutral word for a whole address some account hides, whoever holds it, else null. */
const hiddenAddressName = async (ctx: { db: any }, author: string): Promise<string | null> =>
  isWholeAddress(author) && (await once(ctx, `hiding:${author.trim()}`, () => hidingAddresses(ctx, [author.trim()]))).size ? NEUTRAL_TEAMMATE : null;

/**
 * Rows whose author can be found by account (a task comment, a project update or one of its comments), with the author named for
 * this reader. A stored author that spells an address of the person who wrote it, when they hide it, reads as `namerFor` names
 * them, and so does a row stored under `unnamed` (the word a nameless author is stored under). Any other author is left as
 * written: a name they had, and the name of a role, a run or codecast itself, which is stored next to the account it ran under.
 * A row of names reads nothing. Rows are named before anything takes their `conversation_id` off for the reader.
 */
export async function namedFromAccounts<T extends Record<string, any>>(ctx: { db: any }, readerId: unknown, rows: T[], unnamed?: string): Promise<T[]> {
  const namer = namerFor(ctx, readerId);
  return Promise.all(rows.map(async (r) => {
    const nameless = unnamed !== undefined && r.author === unnamed;
    if (!nameless && !couldSpellAddress(r.author)) return r;
    const writers = (await writersOf(ctx, r)).filter(Boolean);
    const person = nameless ? writers[0] : writers.find((u) => emailHidden(u) && spellsAddress(u, r.author));
    const name = person ? await namer.name(person) : nameless ? null : await hiddenAddressName(ctx, r.author);
    return name === null ? r : { ...r, author: name };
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
    const people = await Promise.all([...ids].map((id) => userOf(ctx, id)));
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
export async function namedPlanLines<T extends Record<string, any>>(ctx: { db: any }, readerId: unknown, plan: { user_id?: unknown; team_id?: unknown }, lines: T[]): Promise<T[]> {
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
      // Not on this team (a former member's): the neutral word.
      return hiddenAddressName(ctx, author);
    })()));
    return found;
  };
  return Promise.all(lines.map(async (l) => {
    if (!l.author || !couldSpellAddress(l.author)) return l;
    const name = await nameOf(l.author);
    return name === null ? l : { ...l, author: name };
  }));
}
