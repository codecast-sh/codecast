import { PAGE_REFERENCE_INDEX, PAGE_REFERENCE_LIMIT } from "./decisionParkWake";
// The pages a decision card publishes, and who may open one.
//
// A page `cast decide` publishes with a card is closed from its first moment
// (artifacts.card_gate, set on create). It opens for its owner, for every
// signed-in member of the card's team (decisionPageTeam), who may be more people
// than may read the card, and for whoever may read the card (userMayRead), so
// nobody is asked a question whose page they can't open. Both are asked of the
// card on every use: moving its session to another team moves the page with it,
// and nothing about the audience is copied here. It is the team gate's door with
// another reason to be shut: the same member token (lib/artifactGates
// mTokenFor), the same check when it is presented.
//
// A leaf: artifacts.ts and sessionDecisions.ts both import it.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isTeamMember } from "../privacy";
import { eTokenFor, isExpired, isGated, isMemberGated, kTokenFor, mTokenFor, READER_HOLDER } from "./artifactGates";
import { artifactUrl } from "./artifactRules";
import { READER_ANGLES } from "@codecast/shared/contracts/cardReaderBrief";
import { cardFilesPage, decisionPageSlugs, userMayRead } from "./decisionAccess";
import { decisionPageTeam } from "./decisionTeam";

type Ctx = { db: any };
type Artifact = Doc<"artifacts">;
type Card = Doc<"session_decisions">;
type GateKeys = { k: string | null; e: string | null; m: string | null };

/** Cards one page keeps: a page republished for card after card keeps its newest. */
const MAX_CARDS = 20;

const pageBySlug = (ctx: Ctx, slug: string): Promise<Artifact | null> =>
  ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();

/** The reads `memberGateAdmits` repeats from page to page (a session, a team, who is in it), kept for one list of pages. */
export type GateReads = Map<string, Promise<any>>;

const once = <T>(reads: GateReads | undefined, key: string, read: () => Promise<T>): Promise<T> => {
  if (!reads) return read();
  if (!reads.has(key)) reads.set(key, read());
  return reads.get(key)!;
};

/** Whether `userId` may open a member gated page today: its owner, else a current member of a regulated page's team
 *  (nobody else, whatever card it hangs on), else a team member or a reader of a card the page was filed on. */
export async function memberGateAdmits(ctx: { db: QueryCtx["db"] }, artifact: Artifact, userId: Id<"users">, reads?: GateReads): Promise<boolean> {
  if (!isMemberGated(artifact)) return false;
  if (userId === artifact.user_id) return true;
  const inTeam = (user: Id<"users">, team: Id<"teams">) => once(reads, `${user}|${team}`, () => isTeamMember(ctx, user, team));
  if (artifact.team_gate) return await inTeam(userId, artifact.team_gate);
  const get = (id: any) => once(reads, String(id), () => ctx.db.get(id));
  for (const id of artifact.card_gate ?? []) {
    const card = (await get(id)) as Card | null;
    if (!card) continue;
    const team = await decisionPageTeam({ db: { get } }, card, inTeam);
    if (team && (await inTeam(userId, team))) return true;
    if (await userMayRead(ctx, userId, card)) return true;
  }
  return false;
}

/** Whether a list may name this page to `userId`. A closed page's title says what it holds, so it is named to the people
 *  who may open it and to nobody else; every other page is the list's own question. */
export async function mayNamePage(ctx: { db: QueryCtx["db"] }, artifact: Artifact, userId: Id<"users">, reads?: GateReads): Promise<boolean> {
  return !isMemberGated(artifact) || (await memberGateAdmits(ctx, artifact, userId, reads));
}

/** A reader key names the round of reading it is for and the hour it was made in, and opens nothing once the next hour is
 *  over: it lasts one to two hours, and both readers of one round get the same one. */
const KEY_HOUR_MS = 3_600_000;
const readerHolder = (card: Card, hour: number, round = card.check_round ?? 0) => `${READER_HOLDER}${card._id}-${card.check_version ?? 0}-${round}-${hour}`;

/** Whether every reader of the card's version has given a verdict. */
export const readersDone = (card: Pick<Card, "checks">): boolean => READER_ANGLES.every((angle) => card.checks?.some((c) => c.angle === angle));

/** Whether a card's own reader key opens this page now: on a page the card was filed on, while a reader still owes a
 *  verdict on the version of the card the key was made for, and for two hours at the most. Session threads can be
 *  public, so a key is taken to be seen by others. */
export async function readerKeyAdmits(ctx: { db: QueryCtx["db"] }, artifact: Artifact, holder: string, now: number): Promise<boolean> {
  const id = holder.startsWith(READER_HOLDER) ? ctx.db.normalizeId("session_decisions", holder.slice(READER_HOLDER.length).split("-")[0]) : null;
  if (!id || artifact.team_gate || !artifact.card_gate) return false;
  const card = await ctx.db.get(id);
  if (card?.status !== "checking" || !cardFilesPage(card, artifact)) return false;
  if (readersDone(card)) return false;
  const hour = Math.floor(now / KEY_HOUR_MS);
  return holder === readerHolder(card, hour) || holder === readerHolder(card, hour - 1);
}

/** The page a publish from `source_path` updates, or null for a new one. A closed page is never handed on: whoever its
 *  cards admit would read what a later one says, and the later card's people the versions before it. So a card's publish
 *  (`card`, with or without --public) reuses a closed page only within the session that filed it, and a plain publish
 *  takes its own session's closed page, else the first ordinary one. With only another session's closed page at the
 *  path it is a new page, closed too (startsClosed); without a session, by hand, it updates that closed one. */
export async function pageToUpdate(
  ctx: { db: QueryCtx["db"] },
  args: { user_id: Id<"users">; source_path: string; session?: Id<"conversations">; card: boolean },
): Promise<Artifact | null> {
  if (args.session) {
    const published = await ctx.db.query("artifacts").withIndex("by_session_conversation", (q) => q.eq("session_conversation_id", args.session)).order("desc").collect();
    for (const page of published) {
      if (!page.card_gate || page.user_id !== args.user_id || page.source_path !== args.source_path) continue;
      const cards = await Promise.all(page.card_gate.map((id) => ctx.db.get(id)));
      if (cards.every((c) => c?.conversation_id === args.session)) return page;
    }
  }
  const atPath = await ctx.db.query("artifacts").withIndex("by_user_path", (q) => q.eq("user_id", args.user_id).eq("source_path", args.source_path)).collect();
  const open = atPath.find((page) => !page.card_gate);
  if (open || args.card) return open ?? null;
  return (args.session ? atPath.find((page) => page.session_conversation_id === args.session) : atPath[0]) ?? null;
}

/** Whether the new page a publish makes starts closed: as the publish asks (`card_only`), else, for a session's plain
 *  publish, when every page made from its file so far is closed. A cast that says nothing of access must not put the file
 *  out again. It opens for its owner until a decision takes it up. */
export async function startsClosed(
  ctx: { db: QueryCtx["db"] },
  args: { user_id: Id<"users">; source_path?: string; session?: Id<"conversations">; force_new?: boolean; card_only?: boolean },
): Promise<boolean> {
  if (args.card_only !== undefined) return args.card_only;
  const { user_id, source_path } = args;
  if (args.force_new || !args.session || !source_path) return false;
  return !!(await ctx.db.query("artifacts").withIndex("by_user_path", (q) => q.eq("user_id", user_id).eq("source_path", source_path)).first())?.card_gate;
}

/** The gate tokens for a page as `holder` would hold them: k for the password wall, e for the email wall, m for the
 *  member gate. Who may be HANDED them is the caller's rule. */
export async function gateKeysFor(artifact: Artifact, holder: string): Promise<GateKeys> {
  return {
    k: artifact.password_hash ? await kTokenFor(artifact.password_hash, artifact.slug) : null,
    e: artifact.email_gate && artifact.owner_key ? await eTokenFor(artifact.owner_key, artifact.slug) : null,
    m: await mTokenFor(artifact, holder),
  };
}

/** The keys a member gated page hands `userId`, or null when it does not admit them. A password or email wall on a
 *  card's page was put there on purpose, to narrow it: being in the team is no way past it. Its owner and the people
 *  who may read the card are handed those keys, as on any page filed on a card; the rest of the team meets the wall. */
export async function memberKeysFor(ctx: { db: QueryCtx["db"] }, artifact: Artifact, userId: Id<"users">): Promise<GateKeys | null> {
  if (!(await memberGateAdmits(ctx, artifact, userId))) return null;
  const keys = await gateKeysFor(artifact, String(userId));
  if (userId === artifact.user_id || artifact.team_gate || !(keys.k || keys.e)) return keys;
  for (const id of artifact.card_gate ?? []) {
    const card = await ctx.db.get(id);
    if (card && (await userMayRead(ctx, userId, card))) return keys;
  }
  return { k: null, e: null, m: keys.m };
}

/** Whether these keys pass every wall the page has. */
export const opensWith = (artifact: Artifact, keys: GateKeys): boolean =>
  (!artifact.password_hash || !!keys.k) && (!artifact.email_gate || !artifact.owner_key || !!keys.e);

/** After a card is asked or edited: its closed pages open for its team and readers, the ones it may open (cardFilesPage), since
 *  a card can name any slug. An open page is left to cardPageClose. Returns the slugs of its pages that anyone with the link can
 *  open, for `cast decide` to say so. */
export async function bindCardPages(ctx: Ctx, cardId: Id<"session_decisions">): Promise<string[]> {
  const card: Card | null = await ctx.db.get(cardId);
  const open: string[] = [];
  if (!card) return open;
  for (const slug of new Set(decisionPageSlugs(card))) {
    const page = await pageBySlug(ctx, slug);
    if (page && !isGated(page)) open.push(slug);
    if (!page?.card_gate || !cardFilesPage(card, page)) continue;
    if (page.card_gate.some((id) => String(id) === String(cardId))) continue;
    await ctx.db.patch(page._id, { card_gate: [...page.card_gate, cardId].slice(-MAX_CARDS) });
  }
  return open;
}

/** The sessions of the page's owner that published it, any version; `unfound` counts the ones no longer on record. */
export async function sessionsPublishing(ctx: { db: QueryCtx["db"] }, page: Artifact): Promise<{ sessions: Set<Id<"conversations">>; unfound: number }> {
  let unfound = 0;
  const sessions = new Set<Id<"conversations">>(page.session_conversation_id ? [page.session_conversation_id] : []);
  const versions = await ctx.db.query("artifact_versions").withIndex("by_artifact", (q) => q.eq("artifact_id", page._id)).collect();
  for (const short of new Set([page, ...versions].map((x) => x.session_short_id))) {
    if (!short) continue;
    const rows = await ctx.db.query("conversations").withIndex("by_short_id", (q) => q.eq("short_id", short)).collect();
    // One stored without a short id of its own can't be looked up by the one its page carries.
    if (!rows.length && short !== page.session_short_id) unfound++;
    for (const row of rows) if (row.user_id === page.user_id) sessions.add(row._id);
  }
  return { sessions, unfound };
}

/** The cards that filed this page, oldest first: every card whose report it is, and the cards of the sessions that
 *  published its kept versions, which name it as an answer's page. A card of any other session that shows it as an
 *  answer's page is not looked for here: no index leads there, and a list of pages is looked up for those first
 *  (lib/pagesShown). `unfound` counts the earlier sessions whose decisions could not be looked at. `room` bounds the
 *  decisions read, open and answered ones first and the newest of each, for a caller that does this beside other work:
 *  the cards past it are left out. */
export async function cardsFiling(ctx: { db: QueryCtx["db"] }, page: Artifact, room?: { cards: number }): Promise<{ cards: Card[]; unfound: number }> {
  const reports = ctx.db.query("session_decisions").withIndex("by_report_slug", (q) => q.eq("report_slug", page.slug));
  const found = room ? await reports.order("desc").take(Math.min(MAX_CARDS, room.cards)) : await reports.collect();
  if (room) room.cards -= found.length;
  const { sessions, unfound } = await sessionsPublishing(ctx, page);
  for (const id of sessions) {
    if (!room) found.push(...(await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q) => q.eq("conversation_id", id)).collect()));
    else for (const status of ["checking", "pending", "answered", "dismissed", "suggested", "withdrawn"] as const) {
      if (room.cards <= 0) break;
      const some = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q) => q.eq("conversation_id", id).eq("status", status)).order("desc").take(room.cards);
      room.cards -= some.length;
      found.push(...some);
    }
  }
  const cards = new Map(found.filter((card) => cardFilesPage(card, page)).map((card) => [String(card._id), card]));
  return { cards: [...cards.values()].sort((a, b) => a._creationTime - b._creationTime), unfound };
}

/** What closing a page that is already out to the people a new page of its cards opens for would do to it, or opening it
 *  again: the patch, or the reason it stays as it is. `regulated` is the regulated team it answers to now, stamped or not. */
export async function audienceChange(ctx: { db: QueryCtx["db"] }, page: Artifact, audience: "team" | "public", regulated: boolean, room?: { cards: number }) {
  // Settled before any card is looked for: opening a page, or leaving it, never waits on how many there are.
  const settled = page.team_gate ? "regulated"
    // Any change of its access would put that team's gate on it, which nothing takes off again.
    : regulated ? "regulated_later"
    : audience === "public" ? (page.card_gate ? null : "already_open")
    : page.card_gate ? "already_closed"
    // A lock its author put on it says who it is for; such a page stays as it is.
    : page.password_hash || page.email_gate ? "own_lock"
    : null;
  // A closed page is described by the cards it holds, whichever sessions they came from.
  const { cards, unfound } = page.card_gate
    ? { cards: (await Promise.all(page.card_gate.map((id) => ctx.db.get(id)))).filter((card) => card !== null), unfound: 0 }
    : settled ? { cards: [], unfound: 0 } : await cardsFiling(ctx, page, room);
  const kept = cards.slice(-MAX_CARDS);
  const teams = new Set<string>();
  for (const card of kept) {
    const team = await decisionPageTeam(ctx, card);
    const name = team && (await ctx.db.get(team))?.name;
    if (name) teams.add(name);
  }
  const skip = settled ?? (audience === "team" && !kept.length ? "no_decision" : null);
  const patch: Partial<Artifact> = audience === "team" ? { card_gate: kept.map((card) => card._id), opened_on_purpose: undefined } : { card_gate: undefined, opened_on_purpose: true };
  return { patch: skip ? null : patch, said: { skip, teams: [...teams], decisions: kept.map((card) => card.short_id ?? String(card._id)), older_decisions: cards.length - kept.length, sessions_not_found: unfound } };
}

/** The addresses a card's reader sessions open its pages at, by a browser with no sign-in or by curl: a closed page's
 *  carries a key of the card's own, nobody's account key, that stops with the reading (readerKeyAdmits). Undefined for a
 *  card with no closed page. */
export async function readerPages(ctx: Ctx, card: Card, now: number = Date.now()): Promise<{ report_url?: string; options: Array<{ label: string; url: string }>; keyed: true } | undefined> {
  let keyed = false;
  const address = async (slug: string): Promise<string> => {
    const page = await pageBySlug(ctx, slug);
    // Once every verdict is in, readers started again are a new round: their key opens from the moment they are named
    // (decisionReaders.registerReadersCore), and the last round's never does again.
    const holder = readerHolder(card, Math.floor(now / KEY_HOUR_MS), (card.check_round ?? 0) + (readersDone(card) ? 1 : 0));
    const ours = page?.card_gate && !page.team_gate && !isExpired(page, now) && card.status === "checking" && cardFilesPage(card, page);
    const m = ours ? await mTokenFor(page, holder) : null;
    if (!m) return artifactUrl(slug);
    keyed = true;
    return `${artifactUrl(slug)}?${new URLSearchParams({ m })}`;
  };
  const report_url = card.report_slug ? await address(card.report_slug) : undefined;
  const options: Array<{ label: string; url: string }> = [];
  for (const o of card.options ?? []) if (o.page_slug) options.push({ label: o.label, url: await address(o.page_slug) });
  return keyed ? { report_url, options, keyed } : undefined;
}

/** What `cast decide show` gives the card's own person while its readers are at work: the keyed addresses, and the same
 *  ones where a cast from before `reader_pages` looks for the page, since it hands its readers `report_url`. */
export async function readerView<S extends { report_url?: string; options: Array<{ label: string; page_url?: string }> }>(ctx: Ctx, card: Card, shaped: S, now?: number) {
  const pages = card.status === "checking" ? await readerPages(ctx, card, now) : undefined;
  if (!pages) return {};
  const options = shaped.options.map((o) => (o.page_url ? { ...o, page_url: pages.options.find((p) => p.label === o.label)?.url ?? o.page_url } : o));
  return { report_url: pages.report_url, options, reader_pages: pages };
}


/** A list's proposed gate must still cover every live reference at the instant access is written. */
export async function listKeepsPageReaders(ctx: { db: QueryCtx["db"] }, page: Artifact, gate: Id<"session_decisions">[]): Promise<boolean> {
  const state = await ctx.db.query("decision_page_reference_index").withIndex("by_key", (q) => q.eq("key", PAGE_REFERENCE_INDEX)).first();
  if (!state?.complete) return false;
  const refs = await ctx.db.query("decision_page_references").withIndex("by_page", (q) => q.eq("page_id", page._id)).take(PAGE_REFERENCE_LIMIT + 1);
  if (refs.length > PAGE_REFERENCE_LIMIT) return false;
  for (const ref of refs) {
    const card = await ctx.db.get(ref.decision_id);
    if (!card || !decisionPageSlugs(card).includes(page.slug)) return false;
    if (!gate.includes(card._id)) return false;
  }
  return true;
}
