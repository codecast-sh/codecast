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
import { eTokenFor, isExpired, isGated, isMemberGated, kTokenFor, mTokenFor } from "./artifactGates";
import { artifactUrl } from "./artifactRules";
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

/** Whether `userId` may open a member gated page today: its owner, else a current member of a regulated page's team
 *  (nobody else, whatever card it hangs on), else a team member or a reader of a card the page was filed on. */
export async function memberGateAdmits(ctx: { db: QueryCtx["db"] }, artifact: Artifact, userId: Id<"users">): Promise<boolean> {
  if (!isMemberGated(artifact)) return false;
  if (userId === artifact.user_id) return true;
  if (artifact.team_gate) return await isTeamMember(ctx, userId, artifact.team_gate);
  for (const id of artifact.card_gate ?? []) {
    const card = await ctx.db.get(id);
    if (!card) continue;
    const team = await decisionPageTeam(ctx, card);
    if (team && (await isTeamMember(ctx, userId, team))) return true;
    if (await userMayRead(ctx, userId, card)) return true;
  }
  return false;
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
 *  a card can name any slug. An open page is left open. Returns the slugs of its pages that anyone with the link can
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

/** The addresses a card's reader sessions open its pages at, by a browser with no sign-in or by curl: a closed page's
 *  carries `userId`'s own key. Undefined for a card with no closed page. */
export async function readerPages(ctx: Ctx, card: Pick<Card, "report_slug" | "options">, userId: Id<"users">): Promise<{ report_url?: string; options: Array<{ label: string; url: string }>; keyed: true } | undefined> {
  let keyed = false;
  const address = async (slug: string): Promise<string> => {
    const page = await pageBySlug(ctx, slug);
    const held = page?.card_gate && !page.team_gate && !isExpired(page) ? await memberKeysFor(ctx, page, userId) : null;
    if (!held) return artifactUrl(slug);
    keyed = true;
    const keys = Object.entries(held).filter((e): e is [string, string] => !!e[1]);
    return `${artifactUrl(slug)}?${new URLSearchParams(keys)}`;
  };
  const report_url = card.report_slug ? await address(card.report_slug) : undefined;
  const options: Array<{ label: string; url: string }> = [];
  for (const o of card.options ?? []) if (o.page_slug) options.push({ label: o.label, url: await address(o.page_slug) });
  return keyed ? { report_url, options, keyed } : undefined;
}
