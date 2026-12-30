// Which of an account's own pages a decision shows that the page was not asked with: beside one of its answers, or as its
// report from another session or account. audienceChange closes a page to the decisions it was asked with and can't see
// such a one (no index leads from a page to it), and whoever reads the page only through it would lose it. So a list of
// pages is looked up here first (`cast publish set - --team`), over the decisions the account can see: its own, and
// those addressed to it, and those of its teams. Only readable decisions name a page in the answer. An unreadable
// decision makes the whole list inconclusive, without examining or reporting its page references.
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isTeamMember } from "../privacy";
import { sessionsPublishing } from "./cardPages";
import { cardFilesPage, decisionPageSlugs, userMayRead } from "./decisionAccess";

type Ctx = { db: QueryCtx["db"] };
type Card = Doc<"session_decisions">;

/** Decisions one call reads. */
export const SHOWN_BATCH = 100;
/** Pages one call looks for. */
export const SHOWN_PAGES = 1000;

/** The open ones come first and once more at the end: a decision that is asked, sent back to its readers or answered while
 *  the others are read moves from one status to another, and would else slip past. */
const STATUSES = ["checking", "pending", "answered", "dismissed", "withdrawn", "suggested", "checking", "pending"] as const satisfies readonly Card["status"][];
// A status added to the table and missing above stops the build here: its decisions would never be read.
({}) satisfies Record<Exclude<Card["status"], (typeof STATUSES)[number]>, never>;

/** Where a look stands: own decisions, then direct shares, then teams; status is its place in STATUSES. */
export type ShownAt = { team: Id<"teams"> | null; status: number; cursor: string | null; direct?: boolean };

/** Read up to `limit` decisions from `at` on. `next` is null once every one was read. */
export async function readShown(ctx: Ctx, user: Id<"users">, slugs: ReadonlySet<string>, at: ShownAt, limit: number): Promise<{ shown: string[]; not_known: boolean; read: number; next: ShownAt | null }> {
  // Asked on every call: a cursor from outside opens no team, and one left halfway is read no further.
  if (at.team && !(await isTeamMember(ctx, user, at.team))) throw new Error("Not a member of that team");
  const status = STATUSES[at.status];
  if (!status) throw new Error("No such place in the decisions");
  const { team } = at;
  const table = ctx.db.query("session_decisions");
  const page = await (at.direct
    ? table.withIndex("by_status_created", (q) => q.eq("status", status))
    : team
    ? table.withIndex("by_team_status_created", (q) => q.eq("team_id", team).eq("status", status))
    : table.withIndex("by_user_status_created", (q) => q.eq("user_id", user).eq("status", status))
  ).paginate({ cursor: at.cursor, numItems: limit });
  const shown = new Set<string>();
  let not_known = false;
  for (const card of page.page) {
    // The direct-share pass finds personal and cross-team asks, including old rows without an inbox entry.
    if (at.direct && !card.asked_user_ids?.includes(user)) continue;
    if (!(await userMayRead(ctx, user, card))) {
      // Do not inspect or disclose which pages an unreadable decision uses. The whole list stays unchanged.
      not_known = true;
      continue;
    }
    for (const slug of decisionPageSlugs(card)) {
      if (slugs.has(slug) && !shown.has(slug) && (await isAnothers(ctx, user, card, slug))) shown.add(slug);
    }
  }
  return { shown: [...shown], not_known, read: page.page.length, next: page.isDone ? await after(ctx, user, at) : { ...at, cursor: page.continueCursor } };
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

/** The next status, then direct shares, then the account's next team in id order. */
async function after(ctx: Ctx, user: Id<"users">, at: ShownAt): Promise<ShownAt | null> {
  if (at.status + 1 < STATUSES.length) return { ...at, status: at.status + 1, cursor: null };
  if (!at.team && !at.direct) return { team: null, direct: true, status: 0, cursor: null };
  const mine = await ctx.db.query("team_memberships").withIndex("by_user_id", (q) => q.eq("user_id", user)).collect();
  const team = mine.map((m) => m.team_id).sort().find((id) => !at.team || id > at.team);
  return team ? { team, status: 0, cursor: null } : null;
}
