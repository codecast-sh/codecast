// A decision closes the open pages it takes up.
//
// A page `cast decide` publishes is closed from its first moment, but only by a cast that asks for it, and a page put
// out with `cast publish` and then attached is open however new the cast. So the server closes it when the decision is
// posted, to the people a page published with the decision opens for (cardPages.memberGateAdmits). It leaves alone a
// page its owner opened on purpose, one with a password or an email wall of its own, and one the decision's account does
// not own. An edit, or the same question asked again, closes only the pages it adds: one that hung on the decision
// before stays as it was.
import { formatSessionMessage } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { enqueuePendingMessage } from "../pendingMessages";
import { SYSTEM_SENDER } from "../sendAttribution";
import { artifactUrl } from "./artifactRules";
import { audienceChange, bindCardPages } from "./cardPages";
import { cardFilesPage, decisionPageSlugs } from "./decisionAccess";
import { bindCardShots } from "./decisionShots";
import { patchPageAccess } from "./heldCopies";
import { pageWorkspace } from "./pageWorkspace";
import { regulatedTeamFor } from "./teamPolicyGuard";

type Ctx = { db: any; scheduler?: any };
type Card = Doc<"session_decisions">;
type Artifact = Doc<"artifacts">;

/** Decisions read to find who else a page was filed for, shared out over the pages of one post, so posting stays small. */
const CARDS_READ = 100;
/** A page its own session made less than this ago was made for the decision: no message of its own. */
const JUST_MADE_MS = 3_600_000;

/** Close one open page to the card's people, or say that it could not be. */
async function closePage(ctx: Ctx, card: Card, page: Artifact, room: { cards: number }): Promise<boolean> {
  const regulated = !!(await regulatedTeamFor(ctx, { workspace: await pageWorkspace(ctx, page) }));
  const { patch } = await audienceChange(ctx, page, "team", regulated, room);
  if (!patch) return false;
  // This card is on it whatever the bounded read found.
  const others = (patch.card_gate ?? []).filter((id) => String(id) !== String(card._id));
  await patchPageAccess(ctx, page, { ...patch, card_gate: [...others.slice(-19), card._id] });
  return true;
}

/** Enough of a question to know it by: a message over the size a session takes would undo the posting. */
const clip = (question: string) => (question.length > 200 ? `${question.slice(0, 200)}…` : question);

const pageLinks = (slugs: string[]) => slugs.map((slug) => artifactUrl(slug)).join(", ");

const closedText = (slugs: string[]) =>
  `${slugs.length === 1 ? "A page of it was" : "Pages of it were"} open to anyone with the link, and the server closed ${slugs.length === 1 ? "it" : "them"}: ${pageLinks(slugs)}. Now only the people this decision's pages open for can read ${slugs.length === 1 ? "it" : "them"}, signed in. If one is meant for someone outside, open it again with Open up, in the page's own settings.`;

const openText = (slugs: string[]) =>
  `${slugs.length === 1 ? "A page of it" : "Pages of it"} could not be closed and may still open for anyone with the link: ${pageLinks(slugs)}. The decision is posted. Tell the person if the page should not be public.`;

/**
 * After a decision is asked, asked again or edited: its closed pages and pictures open for its people (bindCardPages, bindCardShots) and its open
 * ones close. `before` is the row as it stood, whose pages are left as they are. Closing never stops the posting: a page
 * that could not be closed is named to the asking session. Returns the slugs anyone with the link can still open.
 */
export async function takeCardPages(ctx: Ctx, cardId: Id<"session_decisions">, before?: Pick<Card, "report_slug" | "options">, close: typeof closePage = closePage): Promise<string[]> {
  await bindCardShots(ctx, await ctx.db.get(cardId));
  const open = await bindCardPages(ctx, cardId);
  const had = new Set(before ? decisionPageSlugs(before) : []);
  const added = open.filter((slug) => !had.has(slug));
  if (!added.length) return open;
  const card: Card = await ctx.db.get(cardId);
  const now = Date.now();
  const closed: Array<{ slug: string; told: boolean }> = [];
  const failed: string[] = [];
  for (const slug of added) {
    const read = (): Promise<Artifact | null> => ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    const page = await read();
    if (!page || !cardFilesPage(card, page) || page.opened_on_purpose) continue;
    let done = false;
    try {
      done = await close(ctx, card, page, { cards: Math.ceil(CARDS_READ / added.length) });
    } catch (err) {
      console.error("closing a decision's page failed", err);
      // Closed, with only its held copies left to end by themselves.
      done = !!(await read())?.card_gate;
    }
    if (!done) failed.push(slug);
    else closed.push({ slug, told: page.session_conversation_id !== card.conversation_id || now - page.created_at >= JUST_MADE_MS });
  }
  const say = closed.filter((p) => p.told).map((p) => p.slug);
  if (closed.length) await ctx.db.patch(cardId, { closed_pages: [...(card.closed_pages ?? []).filter((p) => !closed.some((c) => c.slug === p.slug)), ...closed] });
  const asker: Doc<"conversations"> | null = say.length || failed.length ? await ctx.db.get(card.conversation_id) : null;
  // A session a person stopped is not started again for this; its answer still says which pages were closed.
  if (asker && !asker.inbox_killed_at) {
    const body = [`About ${card.short_id ?? "your decision"} ("${clip(card.question)}").`, say.length ? closedText(say) : "", failed.length ? openText(failed) : ""].filter(Boolean).join(" ");
    await enqueuePendingMessage(ctx, asker, card.user_id, {
      content: formatSessionMessage("unknown", body, { name: SYSTEM_SENDER, intent: "inform" }),
      client_id: `decision-pages:${cardId}:${now}`,
      human: false,
    });
  }
  const shut = new Set(closed.map((p) => p.slug));
  return open.filter((slug) => !shut.has(slug));
}

/** The line about pages this decision closed that its session has not been told of, for the message with its readers'
 *  verdict; saying it counts as telling. Empty when there is none. */
export async function untoldClosedPages(ctx: Ctx, cardId: Id<"session_decisions">): Promise<string> {
  const pages = ((await ctx.db.get(cardId)) as Card | null)?.closed_pages ?? [];
  const slugs = pages.filter((p) => !p.told).map((p) => p.slug);
  if (!slugs.length) return "";
  await ctx.db.patch(cardId, { closed_pages: pages.map((p) => ({ ...p, told: true })) });
  return `\n\n${closedText(slugs)}`;
}
