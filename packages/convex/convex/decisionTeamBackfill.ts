// Stamps session_decisions.team_id (lib/decisionTeam.ts) on the rows the
// Decisions page and Flows' For you read through by_team_status_created: every
// open decision, and the answered ones asked in the last 14 days (the Answered
// tab reaches back 7 days by answer, so twice that by ask). askCore stamps new
// rows; this covers the ones asked before it did. Dry by default: a dry run
// counts what it would stamp. `auto` drains page by page, open rows then
// answered ones.
//   packages/convex/run.sh decisionTeamBackfill:run '{"auto":true}'
//   packages/convex/run.sh decisionTeamBackfill:run '{"dryRun":false,"auto":true}'
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { decisionPageTeam, decisionTeamFor } from "./lib/decisionTeam";
import { decisionPageSlugs } from "./lib/decisionParkWake";
import { isPriorityCard } from "./lib/priorityCardAccess";

const ANSWERED_REACH_MS = 14 * 24 * 60 * 60 * 1000;
/** A card with more pages than this has its pages' change left uncounted (pagesUnread), so no page of the run reads too much. */
export const MAX_PAGES_PER_CARD = 10;

type Row = Doc<"session_decisions">;
type Kind = "set" | "changed" | "cleared";
type Scope = { status: "pending" | "answered"; since: number };

// stamped = set + changed + cleared: a team where there was none, another team, no team where there was one. A priority
// card is routed by its workspace, not by its session (lib/priorityCardAccess), so the backfill leaves it alone and
// counts it apart, as restampDecisionTeams does. A dry run also counts the pages published with a card whose team's
// access the stamp would change (pageOpens / pageCloses by kind), each page once, and how many of those cards sit in
// a private session.
export type BackfillPage = {
  dryRun: boolean; status: "pending" | "answered"; scanned: number; stamped: number; set: number; changed: number; cleared: number;
  priority: number; team: number; personal: number;
  pageOpens: Record<Kind, number>; pageCloses: Record<Kind, number>; pageCardsPrivate: number; pagesUnread: number;
  done: boolean; cursor: string;
};

/** The row as this backfill would leave it, or null when it would not touch it. */
async function stampedRow(ctx: { db: any }, row: Row, scope: Scope): Promise<Row | null> {
  if (row.status !== scope.status || (scope.status === "answered" && row.created_at < scope.since)) return null;
  if (isPriorityCard(row) || (row.status as string) === "suggested") return null;
  const team = await decisionTeamFor(ctx, row);
  return String(team ?? "") === String(row.team_id ?? "") ? null : { ...row, team_id: team };
}

/**
 * How the stamp of `card` changes who may open each closed page published with it (lib/cardPages memberGateAdmits: a
 * card_gate page with no team_gate opens to the team decisionPageTeam names for any of its cards). Each page is
 * judged with every card on it as this backfill would leave it, and counted at the first card on it the backfill
 * stamps that still names the page (decisionPageSlugs), so a page is counted once however many of its cards are
 * stamped. A page is found only through a stamped card that names it: pages named by no stamped card any more (republished
 * for a later card, an option removed) are not counted, though memberGateAdmits asks card_gate alone.
 */
async function pageChanges(ctx: { db: any }, card: Row, scope: Scope): Promise<{ opens: number; closes: number } | "unread"> {
  const slugs = [...new Set(decisionPageSlugs(card))];
  if (slugs.length > MAX_PAGES_PER_CARD) return "unread";
  let opens = 0, closes = 0;
  for (const slug of slugs) {
    const page: Doc<"artifacts"> | null = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    if (!page || page.team_gate || !page.card_gate?.some((id) => String(id) === String(card._id))) continue;
    const before = new Set<string>(), after = new Set<string>();
    let first: Id<"session_decisions"> | null = null;
    for (const id of page.card_gate) {
      const row: Row | null = await ctx.db.get(id);
      if (!row) continue;
      const stamped = await stampedRow(ctx, row, scope);
      if (stamped && !first && decisionPageSlugs(row).includes(page.slug)) first = row._id;
      const now = await decisionPageTeam(ctx, row);
      const then = stamped ? await decisionPageTeam(ctx, stamped) : now;
      if (now) before.add(String(now));
      if (then) after.add(String(then));
    }
    if (String(first) !== String(card._id)) continue;
    if ([...after].some((t) => !before.has(t))) opens++;
    if ([...before].some((t) => !after.has(t))) closes++;
  }
  return { opens, closes };
}

export async function backfillPage(
  ctx: { db: any },
  args: { dryRun: boolean; status: "pending" | "answered"; since: number; cursor: string | null; numItems: number },
): Promise<BackfillPage> {
  const page = await ctx.db.query("session_decisions")
    .withIndex("by_status_created", (q: any) => (args.status === "pending" ? q.eq("status", "pending") : q.eq("status", "answered").gte("created_at", args.since)))
    .paginate({ cursor: args.cursor, numItems: args.numItems });
  const out: BackfillPage = {
    dryRun: args.dryRun, status: args.status, scanned: page.page.length, stamped: 0, set: 0, changed: 0, cleared: 0, priority: 0, team: 0, personal: 0,
    pageOpens: { set: 0, changed: 0, cleared: 0 }, pageCloses: { set: 0, changed: 0, cleared: 0 }, pageCardsPrivate: 0, pagesUnread: 0,
    done: page.isDone, cursor: page.continueCursor,
  };
  const scope: Scope = { status: args.status, since: args.since };
  for (const row of page.page as Row[]) {
    if (isPriorityCard(row)) { out.priority++; continue; }
    const stamped = await stampedRow(ctx, row, scope);
    const stamp = stamped ? stamped.team_id : row.team_id;
    if (stamp) out.team++; else out.personal++;
    if (!stamped) continue;
    const kind: Kind = !row.team_id ? "set" : stamp ? "changed" : "cleared";
    out[kind]++;
    out.stamped++;
    if (!args.dryRun) { await ctx.db.patch(row._id, { team_id: stamp }); continue; }
    const pages = await pageChanges(ctx, row, scope);
    if (pages === "unread") { out.pagesUnread++; continue; }
    out.pageOpens[kind] += pages.opens;
    out.pageCloses[kind] += pages.closes;
    if (pages.opens + pages.closes > 0 && (await ctx.db.get(row.conversation_id))?.is_private) out.pageCardsPrivate++;
  }
  return out;
}

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    status: v.optional(v.union(v.literal("pending"), v.literal("answered"))),
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
    since: v.optional(v.number()),
    auto: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const status = args.status ?? "pending";
    const numItems = args.numItems ?? 200;
    // Fixed on the first page, so every continuation reads the same range.
    const since = args.since ?? Date.now() - ANSWERED_REACH_MS;
    const result = await backfillPage(ctx, { dryRun, status, since, cursor: args.cursor ?? null, numItems });
    if (args.auto) {
      const next = !result.done ? { status, cursor: result.cursor } : status === "pending" ? { status: "answered" as const, cursor: undefined } : null;
      if (next) await ctx.scheduler.runAfter(0, internal.decisionTeamBackfill.run, { dryRun, numItems, since, auto: true, ...next });
    }
    console.log(JSON.stringify({ decisionTeamBackfill: result }));
    return result;
  },
});
