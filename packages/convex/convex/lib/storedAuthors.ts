// Who the author of old text reads as, now. A task comment, a project update (and a comment on it) and a plan's log line keep
// the name they were written under, which for a person who showed none was their address or the part before the @. When one is
// read, the author is named again for this reader. A leaf next to personNaming: what is looked up is kept for the request, so a
// list costs a read per person or stored name and not one per row, and text that is plainly a name costs nothing.
import { couldSpellAddress, emailHidden, foldedText, namerFor, NEUTRAL_TEAMMATE, spellsAddress, type Namer } from "./personNaming";

type Ctx = { db: any };
/** What a row was written on: its owner and team, the people who may be named in it. */
type Place = { user_id?: unknown; team_id?: unknown } | null | undefined;

// Every read below is kept for the request (one `ctx.db`), the way callSpeakers keeps its own.
const kept = new WeakMap<object, Map<string, Promise<any>>>();
const once = <T = any>(ctx: Ctx, key: string, read: () => Promise<T>): Promise<T> => {
  let byKey = kept.get(ctx.db);
  if (!byKey) kept.set(ctx.db, (byKey = new Map()));
  let found = byKey.get(key);
  if (!found) byKey.set(key, (found = read()));
  return found;
};

const userOf = (ctx: Ctx, id: unknown): Promise<any> => once(ctx, `user:${String(id)}`, () => ctx.db.get(id));

const conversationOf = (ctx: Ctx, id: unknown): Promise<any> => once(ctx, `conversation:${String(id)}`, () => ctx.db.get(id));
/** The session a plan's line names: the agent's session id, or for a run the conversation's own id. */
const sessionNamed = (ctx: Ctx, ref: string): Promise<any> => once(ctx, `session:${ref}`, async () => {
  const session = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", ref)).first();
  const id = session ? null : ctx.db.normalizeId("conversations", ref);
  return session ?? (id ? await conversationOf(ctx, id) : null);
});

/** Whose words a row may be, by account: the author it carries, else the account an update was posted from, else the people of the
 *  session it was posted from (a post from a session carries no author: whoever runs it, and whoever wrote it before a hand over). */
async function writersOf(ctx: Ctx, row: Record<string, any>): Promise<any[]> {
  const own = row.author_user_id ?? row.user_id;
  if (own) return [await userOf(ctx, own)];
  if (!row.conversation_id) return [];
  const conversation = await conversationOf(ctx, row.conversation_id);
  return Promise.all([...new Set([conversation?.user_id, conversation?.author_user_id].filter(Boolean))].map((id) => userOf(ctx, id)));
}

/** How many accounts are read for one part before the @ (`info@`, `john@`). A part more accounts than this share points at nobody. */
const HOLDERS_READ = 100;

/** The accounts whose primary address a stored author is, or is the part before the @ of, wherever they are now: found by the index
 *  addresses have, where every `mia.cole@...` sits between `mia.cole@` and `mia.coleA`, the next character after the @. An address
 *  that is only an alternate has no index and is found through the row's own account or session (`writersOf`) alone. */
function holdersOf(ctx: Ctx, author: string): Promise<any[]> {
  return once(ctx, `holders:${author}`, async () => {
    const found = new Map<string, any>();
    for (const text of new Set([author.trim(), foldedText(author).replace(/\s+/g, "")])) {
      if (!text) continue;
      const rows = await ctx.db.query("users").withIndex("email", (q: any) => (text.includes("@") ? q.eq("email", text) : q.gte("email", `${text}@`).lt("email", `${text}A`))).take(HOLDERS_READ);
      for (const u of rows) found.set(String(u._id), u);
    }
    return [...found.values()];
  });
}

/** Whether a person may be named in a place: its owner, or a member of its team. */
const belongs = async (ctx: Ctx, place: Place, person: any): Promise<boolean> =>
  String(person._id) === String(place?.user_id) || (!!place?.team_id && !!(await once(ctx, `member:${String(place.team_id)}:${String(person._id)}`, () =>
    ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", person._id).eq("team_id", place.team_id)).first())));

/** What codecast signs its own notes with: never a person's words, whoever has such an address. */
const OWN_WORDS = new Set(["line", "codecast", "ground", "retitle"]);

/** The people and the role bots of a place who hide nothing, by the name they go by. Read only once a stored name was found to be
 *  the part before the @ of somebody elsewhere who hides it. */
const goesBy = async (ctx: Ctx, place: Place, name: string): Promise<boolean> => {
  if (!place?.team_id) return false;
  const team: any[] = await once(ctx, `team:${String(place.team_id)}`, async () => {
    const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", place.team_id)).collect();
    return (await Promise.all(members.map((m: any) => userOf(ctx, m.user_id)))).filter(Boolean);
  });
  return team.some((u) => !emailHidden(u) && foldedText(u.name ?? "").trim() === foldedText(name).trim());
};

/** Where an author's words stand: the place, and the session they were posted from when one is known. */
type Where = { place: () => Promise<Place>; session: () => Promise<any>; outsiders?: boolean };

/**
 * What an author reads as when only the stored text tells who it was: the name of a member of the place who hides the address it
 * spells, else the neutral word when an account that is not there (a former member's) hides it, else null (left as written).
 * A part before the @ is a word somebody else can have too, so it is left when it is codecast's own, when a role or a run said it,
 * when it is the login or the part before the @ of a member who hides nothing, and, for an account that is not there, when it is
 * the name a member goes by. `outsiders` false looks at the members alone. Nothing past the first lookup is read when nobody hides.
 */
async function hiddenHolderName(ctx: Ctx, namer: Namer, author: string, where: Where): Promise<string | null> {
  const whole = author.includes("@");
  if (!whole && OWN_WORDS.has(author)) return null;
  const holders = await holdersOf(ctx, author);
  const hiders = holders.filter(emailHidden);
  if (!hiders.length) return null;
  const place = await where.place();
  if (!whole) {
    const session = await where.session();
    if (session?.standing_role_id || session?.is_workflow_primary) return null;
    const sameLogin: any[] = await once(ctx, `login:${author}`, () => ctx.db.query("users").withIndex("by_github_username", (q: any) => q.eq("github_username", author.trim())).take(HOLDERS_READ));
    for (const u of [...holders, ...sameLogin]) if (!emailHidden(u) && (await belongs(ctx, place, u))) return null;
  }
  for (const u of hiders) if (await belongs(ctx, place, u)) return namer.name(u);
  return where.outsiders === false || (!whole && (await goesBy(ctx, place, author))) ? null : NEUTRAL_TEAMMATE;
}

/**
 * Rows whose author can be found by account (a task comment, a project update or one of its comments), with the author named for
 * this reader. A stored author that spells an address of the person who wrote it, when they hide it, reads as `namerFor` names
 * them, and so does a row stored under `unnamed` (the word a nameless author is stored under). When the account does not tell (a
 * session that is gone, or one the writer did not run), the stored text does, against the task's or the project's people. Any other
 * author is left as written: a name they had, and the name of a role, a run or codecast itself, which is stored next to the account
 * it ran under. The copy an outside tracker's stamp keeps (`external.author`) reads the same. Rows are named before anything takes
 * their `conversation_id` off for the reader.
 */
export async function namedFromAccounts<T extends Record<string, any>>(ctx: Ctx, readerId: unknown, rows: T[], unnamed?: string): Promise<T[]> {
  const namer = namerFor(ctx, readerId);
  const nameOf = async (r: T): Promise<string | null> => {
    const nameless = unnamed !== undefined && r.author === unnamed;
    if (!nameless && !couldSpellAddress(r.author)) return null;
    const writers = (await writersOf(ctx, r)).filter(Boolean);
    if (nameless) return writers.length ? namer.name(writers[0]) : null;
    const person = writers.find((u) => emailHidden(u) && spellsAddress(u, r.author));
    if (person) return namer.name(person);
    // A part before the @ is looked for only on a person's or a session's own words: a note of codecast's carries neither.
    const own = r.author_user_id ?? r.user_id;
    if (!r.author.includes("@") && (own ? writers.length > 0 : !r.conversation_id)) return null;
    const placeId = r.task_id ?? r.project_id;
    return hiddenHolderName(ctx, namer, r.author, {
      place: () => once(ctx, `place:${String(placeId)}`, async () => (placeId ? ctx.db.get(placeId) : null)),
      session: async () => (r.conversation_id ? conversationOf(ctx, r.conversation_id) : null),
      outsiders: r.author.includes("@") || writers.length === 0,
    });
  };
  return Promise.all(rows.map(async (r) => {
    const name = await nameOf(r);
    return name === null ? r : { ...r, author: name, ...(r.external?.author === r.author ? { external: { ...r.external, author: name } } : {}) };
  }));
}

/**
 * A plan's log lines with their stored author named for this reader (`readerId` null for a reader nobody has proved). A line
 * carries no user id, only the name its writer had and the session it came from, so the text tells (`hiddenHolderName`).
 */
export async function namedPlanLines<T extends Record<string, any>>(ctx: Ctx, readerId: unknown, plan: Place, lines: T[]): Promise<T[]> {
  const namer = namerFor(ctx, readerId);
  const names = new Map<string, Promise<string | null>>();
  const nameOf = (author: string, sessionId?: string) => {
    const key = `${sessionId ?? ""} ${author}`;
    let name = names.get(key);
    if (!name) names.set(key, (name = hiddenHolderName(ctx, namer, author, { place: async () => plan, session: async () => (sessionId ? sessionNamed(ctx, sessionId) : null) })));
    return name;
  };
  return Promise.all(lines.map(async (l) => {
    const name = couldSpellAddress(l.author) ? await nameOf(l.author, l.session_id) : null;
    return name === null ? l : { ...l, author: name };
  }));
}

/** Whole plan rows, the way a list or a sync hands them out, with their log lines' authors named for this reader. */
export async function plansWithNamedLines<T extends Record<string, any>>(ctx: Ctx, readerId: unknown, plans: T[]): Promise<T[]> {
  return Promise.all(plans.map(async (p) => (p.entries ? { ...p, entries: await namedPlanLines(ctx, readerId, p, p.entries) } : p)));
}
