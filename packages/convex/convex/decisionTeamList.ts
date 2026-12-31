// The Decisions page's Team view: every decision of one workspace the viewer
// may read, whoever owns it, open ones whole and the last week's answered
// ones (ANSWERED_WINDOW_MS, by when the answer landed). A team's are the decisions routed to it (session_decisions.team_id:
// its problem's team, else the asking conversation's); the personal
// workspace's are the viewer's own sessions' routed to no team. Each row still answers to userMayRead, so a
// private session's decisions stay its owner's. Open line decisions are left
// to listOpenForLines, which the page mounts beside this, so every open row
// has one feed answering for it: a flow decision is the line feed's only when
// its task is one of the workspace's open problems (lineFeedHoldsTask), and a
// change flow's gate on a plain task stays here. Rows read the same as every other decision
// feed's (decisionRowsForViewer), stamped `team_workspace` for the web's prune.
// Answers older than the week are read on demand, a page at a time
// (listAnsweredPage), and found by their words (searchAnswered): the same rows,
// the same userMayRead, the same stamp.
import { query } from "./_generated/server";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "./_generated/dataModel";
import { isTeamMember } from "./privacy";
import { userMayRead } from "./lib/decisionAccess";
import { currentDecisions } from "./lib/superseded";
import { decisionRowsForViewer, inViewerQueue, withLiveSession } from "./sessionDecisions";
import { lineFeedHoldsTask } from "./lib/lineFeed";
import { searchWords } from "./lib/decisionParkWake";
import { ANSWERED_WINDOW_MS } from "@codecast/shared/contracts/answeredWindow";

export { ANSWERED_WINDOW_MS };

type Ctx = { db: any };
type DecisionRow = Doc<"session_decisions">;

/** Newest open decisions one read covers, the line feed's cap. */
const OPEN_CAP = 2000;
/** How many answers the Answered tab's live read takes, back to ANSWERED_WINDOW_MS; the rest of the week and older answers
 *  come by listAnsweredPage. Counted before the rows the viewer may not read are left out. */
const ANSWERED_CAP = 500;

const isLineDecision = (d: DecisionRow) => !!d.workflow_run_id && !!d.task_id;

/** The workspace key as [kind, id] when the viewer may list it: their own personal workspace, or a team they are in. */
async function listableWorkspace(ctx: Ctx, userId: Id<"users">, workspace: string): Promise<{ team: Id<"teams"> | null } | null> {
  const [kind, id] = workspace.split(":");
  if (kind === "user") return id === String(userId) ? { team: null } : null;
  if (kind !== "team" || !id || !ctx.db.normalizeId("teams", id)) return null;
  return (await isTeamMember(ctx as any, userId, id as Id<"teams">)) ? { team: id as Id<"teams"> } : null;
}

/** A page of answered rows as the Team view's feed sends them: the readable, standing ones, stamped for the workspace. */
async function answeredRowsForViewer(ctx: Ctx, userId: Id<"users">, workspace: string, team: Id<"teams"> | null, given: Array<DecisionRow | null>) {
  const readable: DecisionRow[] = [];
  for (const d of given) {
    if (!d || d.status !== "answered" || d.trial || (team ? String(d.team_id ?? "") !== String(team) : !!d.team_id)) continue;
    if (await userMayRead(ctx, userId, d)) readable.push(d);
  }
  const standing = await withLiveSession(ctx, await currentDecisions(ctx, readable));
  return decisionRowsForViewer(ctx, userId, standing, (r) => inQueueAsTheQueueSays(ctx, r, userId), { team_workspace: workspace });
}

const EMPTY_PAGE = { page: [], isDone: true, continueCursor: "" };

/** The rows the Team view lists for one workspace key, before the per-viewer stamps. A team's come off its own rows
 *  (session_decisions.team_id, lib/decisionTeam.ts): open ones by by_team_status_created, the week's answers by
 *  by_team_status_resolved; the personal workspace's off the viewer's own (by_user_status, by_user_status_resolved),
 *  those routed to no team. */
export const teamDecisionsCore = async (ctx: Ctx, userId: Id<"users">, workspace: string, now: number): Promise<DecisionRow[]> =>
  (await teamDecisionsRead(ctx, userId, workspace, now)).rows;

/** The same rows, and whether the answers stopped at ANSWERED_CAP: the week may then hold older ones this read left out. */
async function teamDecisionsRead(ctx: Ctx, userId: Id<"users">, workspace: string, now: number): Promise<{ rows: DecisionRow[]; capped: boolean }> {
  const [kind, id] = workspace.split(":");
  if (kind === "user" ? id !== String(userId) : kind !== "team" || !(await isTeamMember(ctx as any, userId, id as Id<"teams">))) return { rows: [], capped: false };
  const since = now - ANSWERED_WINDOW_MS;
  let open: DecisionRow[];
  let answered: DecisionRow[];
  let capped: boolean;
  if (kind === "team") {
    const team = id as Id<"teams">;
    open = await ctx.db.query("session_decisions").withIndex("by_team_status_created", (q: any) => q.eq("team_id", team).eq("status", "pending")).order("desc").take(OPEN_CAP);
    answered = await ctx.db.query("session_decisions")
      .withIndex("by_team_status_resolved", (q: any) => q.eq("team_id", team).eq("status", "answered").gte("resolved_at", since))
      .order("desc").take(ANSWERED_CAP);
    capped = answered.length >= ANSWERED_CAP;
  } else {
    open = (await ctx.db.query("session_decisions").withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "pending")).take(OPEN_CAP))
      .filter((d: DecisionRow) => !d.team_id);
    const mine: DecisionRow[] = await ctx.db.query("session_decisions")
      .withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", userId).eq("status", "answered").gte("resolved_at", since))
      .order("desc").take(ANSWERED_CAP);
    capped = mine.length >= ANSWERED_CAP;
    answered = mine.filter((d) => !d.team_id);
  }
  const tasks = new Map<string, Doc<"tasks"> | null>();
  const lineFeeds = async (d: DecisionRow) => {
    if (!isLineDecision(d)) return false;
    const key = String(d.task_id);
    if (!tasks.has(key)) tasks.set(key, await ctx.db.get(d.task_id));
    return lineFeedHoldsTask(tasks.get(key), workspace);
  };
  const openHere: DecisionRow[] = [];
  for (const d of open) if (!(await lineFeeds(d))) openHere.push(d);
  const candidates = [
    ...openHere,
    ...answered,
  ].filter((d) => !d.trial);
  const out: DecisionRow[] = [];
  for (const d of candidates) if (await userMayRead(ctx, userId, d)) out.push(d);
  return { rows: out, capped };
}

/** `in_queue` as the viewer's queue feed (listForUser) would send the same row, so the two feeds never flip it: an open
 *  row by its inbox row, an answered one by whether the viewer was asked it. */
async function inQueueAsTheQueueSays(ctx: Ctx, row: DecisionRow, userId: Id<"users">): Promise<boolean> {
  if (row.status === "pending") return inViewerQueue(ctx, row, userId);
  return row.asked_user_ids === undefined ? String(row.user_id) === String(userId) : row.asked_user_ids.some((u) => String(u) === String(userId));
}

/** With `reach`, the rows and whether the answers were capped, so the web knows how far back they go (web
 *  lib/decisions/answeredReads, liveReach). Without it, the rows alone, as clients from before `reach` read them. */
export const listForTeam = query({
  args: { workspace: v.string(), reach: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return args.reach ? { rows: [], capped: false } : [];
    const { rows, capped } = await teamDecisionsRead(ctx, userId, args.workspace, Date.now());
    const standing = await withLiveSession(ctx, await currentDecisions(ctx, rows));
    const sent = await decisionRowsForViewer(ctx, userId, standing, (r) => inQueueAsTheQueueSays(ctx, r, userId), { team_workspace: args.workspace });
    return args.reach ? { rows: sent, capped } : sent;
  },
});

/**
 * The Answered view read back past what listForTeam sends, newest answer first, a page at a time: the workspace's answered decisions
 * answered before `before` (where the client's live rows end, held for the whole walk so the cursor stays
 * valid). A team's come off by_team_status_resolved; the personal workspace's off the viewer's own, those routed to no
 * team. A page can hold fewer rows than asked for: rows the viewer may not read are left out.
 */
export const listAnsweredPage = query({
  args: { workspace: v.string(), before: v.number(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return EMPTY_PAGE;
    const where = await listableWorkspace(ctx, userId, args.workspace);
    if (!where) return EMPTY_PAGE;
    const result = where.team
      ? await ctx.db.query("session_decisions")
        .withIndex("by_team_status_resolved", (q) => q.eq("team_id", where.team!).eq("status", "answered").lt("resolved_at", args.before))
        .order("desc").paginate(args.paginationOpts)
      : await ctx.db.query("session_decisions")
        .withIndex("by_user_status_resolved", (q) => q.eq("user_id", userId).eq("status", "answered").lt("resolved_at", args.before))
        .order("desc").paginate(args.paginationOpts);
    // Only the rows the viewer may read, and the cursor: the client takes the page's edges from the rows it was sent
    // (web lib/decisions/answeredReads), so a page says nothing of a row it left out.
    return { page: await answeredRowsForViewer(ctx, userId, args.workspace, where.team, result.page), isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

/**
 * The workspace's answered decisions whose words (question, answer, options, context) match `query`, best match
 * first, a page at a time, through decision_search (lib/decisionParkWake.ts). Every hit is read back as its decision and
 * answers to userMayRead, exactly as the feed's rows do.
 */
export const searchAnswered = query({
  args: { workspace: v.string(), query: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    const words = searchWords(args.query);
    if (!userId || !words) return EMPTY_PAGE;
    const where = await listableWorkspace(ctx, userId, args.workspace);
    if (!where) return EMPTY_PAGE;
    const result = await ctx.db.query("decision_search")
      .withSearchIndex("search_text", (q) => (where.team ? q.search("text", words).eq("team_id", where.team) : q.search("text", words).eq("user_id", userId).eq("team_id", undefined)))
      .paginate(args.paginationOpts);
    const decisions = await Promise.all(result.page.map((h) => ctx.db.get(h.decision_id)));
    return { page: await answeredRowsForViewer(ctx, userId, args.workspace, where.team, decisions), isDone: result.isDone, continueCursor: result.continueCursor };
  },
});
