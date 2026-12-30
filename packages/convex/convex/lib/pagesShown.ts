// Look only at indexed references to the requested own pages, after the legacy fill is complete.
// Readability is checked from each live decision. An unreadable or stale reference makes the
// whole list inconclusive without identifying which page it uses.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { PAGE_REFERENCE_LIMIT } from "./decisionParkWake";
import { sessionsPublishing } from "./cardPages";
import { cardFilesPage, decisionPageSlugs, userMayRead } from "./decisionAccess";

type Ctx = { db: QueryCtx["db"] };
type Card = Doc<"session_decisions">;

/** Decisions one call reads. */
export const SHOWN_BATCH = 100;
/** Pages one call looks for. */
export const SHOWN_PAGES = 1000;

/** Where the next indexed page lookup starts. No account or team enumeration is needed. */
export type ShownAt = { page: number };

/** Read at most the per-page bound, reserving it from this call's remaining budget first. */
export async function readShown(ctx: Ctx, user: Id<"users">, slugs: ReadonlySet<string>, at: ShownAt, limit: number): Promise<{ shown: string[]; not_known: boolean; read: number; next: ShownAt | null }> {
  if (!Number.isSafeInteger(at.page) || at.page < 0 || at.page > slugs.size) throw new Error("Invalid page cursor");
  const slug = [...slugs][at.page];
  if (slug === undefined) return { shown: [], not_known: false, read: 0, next: null };
  if (limit < PAGE_REFERENCE_LIMIT + 1) return { shown: [], not_known: false, read: limit, next: at };
  const page = await ctx.db.query("artifacts").withIndex("by_slug", (q) => q.eq("slug", slug)).first();
  let not_known = false, shown = false, read = 1;
  if (page?.user_id === user) {
    const refs = await ctx.db.query("decision_page_references").withIndex("by_page", (q) => q.eq("page_id", page._id)).take(PAGE_REFERENCE_LIMIT + 1);
    read = Math.max(1, refs.length);
    not_known = refs.length > PAGE_REFERENCE_LIMIT;
    if (!not_known) for (const ref of refs) {
      const card = await ctx.db.get(ref.decision_id);
      if (!card || !decisionPageSlugs(card).includes(slug)) { not_known = true; continue; }
      if (!(await userMayRead(ctx, user, card))) { not_known = true; continue; }
      shown ||= await isAnothers(ctx, user, card, slug);
    }
  }
  return { shown: shown && !not_known ? [slug] : [], not_known, read, next: at.page + 1 < slugs.size ? { page: at.page + 1 } : null };
}

/** Whether `card` shows the account's page `slug` without being one it was asked with (cardsFiling), or, once the page is
 *  closed, without being one it opens for. */
async function isAnothers(ctx: Ctx, user: Id<"users">, card: Card, slug: string): Promise<boolean> {
  const page = await ctx.db.query("artifacts").withIndex("by_slug", (q) => q.eq("slug", slug)).first();
  if (!page || page.user_id !== user) return false;
  // A closed page opens for the decisions it holds and no other, also of those it was asked with: it holds the newest twenty.
  if (page.card_gate) return !page.card_gate.includes(card._id);
  if (!cardFilesPage(card, page)) return true;
  if (card.report_slug === slug || card.conversation_id === page.session_conversation_id) return false;
  return !(await sessionsPublishing(ctx, page)).sessions.has(card.conversation_id);
}
