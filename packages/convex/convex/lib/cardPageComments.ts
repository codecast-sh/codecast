// A decision card's page (its report_slug) is where a person answers the card
// in their own words. So a comment there from someone who may steer goes to
// the session that asked the card, whatever the page's "Send to agent" toggle
// says and whichever session published the page (often a presenter subagent).
// sd-7325: the owner's answer on the page stayed discussion, and the asker
// never heard it.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

type Card = Doc<"session_decisions">;

const LIVE: ReadonlySet<Card["status"]> = new Set(["pending", "checking"]);

/** The page owner's live cards whose page this is. Only the owner's own: any
 *  session can name any slug as its report, and a card must never draw
 *  another account's comments into its session. */
export async function liveCardsOnPage(ctx: { db: QueryCtx["db"] }, artifact: Doc<"artifacts">): Promise<Card[]> {
  const rows = await ctx.db
    .query("session_decisions")
    .withIndex("by_report_slug", (q) => q.eq("report_slug", artifact.slug))
    .order("desc")
    .take(20);
  return rows.filter((d) => LIVE.has(d.status) && d.user_id === artifact.user_id);
}

/** Where one delivery goes: each live card's asker, with the cards it asked;
 *  with no live card, the session that published the page. */
export function commentTargets(artifact: Doc<"artifacts">, cards: Card[]): Array<{ to: Id<"conversations">; cards: Card[] }> {
  if (!cards.length) return artifact.session_conversation_id ? [{ to: artifact.session_conversation_id, cards: [] }] : [];
  const byAsker = new Map<string, { to: Id<"conversations">; cards: Card[] }>();
  for (const d of cards) {
    const target = byAsker.get(String(d.conversation_id)) ?? { to: d.conversation_id, cards: [] };
    target.cards.push(d);
    byAsker.set(String(d.conversation_id), target);
  }
  return [...byAsker.values()];
}

/** What the asker reads first: which of its cards this page belongs to, and
 *  what the comments let it do with the card. Only the owner's own words can
 *  answer it: a teammate's comment reaches the asker as input for its user. */
export function cardNoteLines(cards: Card[]): string[] {
  return cards.map((d) => {
    const id = d.short_id ?? "your card";
    return [
      `This is the page of your open decision card ${id}: "${d.question}".`,
      // A session cannot answer its own card (sessionDecisions answererFor), so the
      // two moves named are the asker's own: withdraw with the person's words, or edit.
      `Only your user's own comments can answer it. When one settles it, act on their answer and withdraw the card with their words as the reason (\`cast decide cancel ${id} --note -\`). When one changes the question, rewrite the card (\`cast decide edit ${id}\`).`,
      `A teammate's comment never answers the card: bring it to your user.`,
    ].join(" ");
  });
}
