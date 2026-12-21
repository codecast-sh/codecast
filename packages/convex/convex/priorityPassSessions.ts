// Moving a priority's sessions in bounded pages (the pass's merges and the
// person's): the first page in the caller's transaction, the rest by
// scheduled runs, and sessionMover, which moves sessions and counts again what
// they left and joined.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { inWorkspace } from "./priorityPassInputs";

const self = (internal as any).priorityPassSessions;
/** A priority's sessions are counted from the index up to this many; past it the stored count goes on by the moves and is flagged. */
export const SESSION_COUNT_CAP = 500;

/** The most sessions of one priority one transaction moves; a scheduled run takes the next page, and the next, until none is left. */
export const SESSION_PAGE = 200;

/** One page of a priority's sessions created after `after`, oldest first: the cursor is the last one's _creationTime. */
const sessionPage = (ctx: { db: any }, priorityId: Id<"priorities">, after: number): Promise<Doc<"conversations">[]> =>
  ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", priorityId).gt("_creationTime", after)).take(SESSION_PAGE);

type MergePage = { next: number | null; into: Id<"priorities"> };

/** How many merges a page follows from the survivor it was given to the one that is live now. */
const MERGE_HOPS = 5;

/** The priority `into` was merged into since, followed to the live one (at most MERGE_HOPS hops). */
async function liveSurvivor(ctx: { db: any }, into: Id<"priorities">): Promise<Doc<"priorities"> | null> {
  let row: Doc<"priorities"> | null = await ctx.db.get(into);
  for (let hop = 0; row?.status === "merged" && row.merged_into && hop < MERGE_HOPS; hop++) {
    const next: Doc<"priorities"> | null = await ctx.db.get(row.merged_into);
    if (!next) break;
    row = next;
  }
  return row;
}

/**
 * One page of a merge: each session still on `from` goes to `into`, keeping
 * who placed it; one the person said is not part of `into` lets go. `scope`
 * keeps only sessions of that person in that workspace (the pass's). Returns
 * where the next page starts (or null) and the survivor it went to.
 */
export async function moveMergedPage(ctx: { db: any }, from: Id<"priorities">, to: Id<"priorities">, after: number, scope?: { user_id: Id<"users">; workspace: string }): Promise<MergePage> {
  // A survivor merged away since the merge began: the pages go on to the one it went to.
  const intoRow = await liveSurvivor(ctx, to);
  const into = intoRow?._id ?? to;
  const page = await sessionPage(ctx, from, after);
  const { move, recount } = sessionMover(ctx);
  const vis = sessionVisibility(ctx);
  for (const conv of page) {
    if (scope && !(await inWorkspace(vis, conv, scope.user_id, scope.workspace))) continue;
    const not = (conv.priority_not ?? []).some((id) => String(id) === String(into));
    // A merge keeps the priority's workspace, so a filing from another workspace stays one.
    await move(conv, not ? undefined : into, conv.priority_set_by, !!conv.priority_across);
  }
  if (intoRow) await recount();
  return { next: page.length === SESSION_PAGE ? page[page.length - 1]._creationTime : null, into };
}

/**
 * The rest of a merge past its first page, a page a run (moveMergedPage):
 * idempotent, it touches only sessions still on `from`. `step_keys` is
 * ignored: a page scheduled before milestones went still carries it (pl-1199
 * follow-up: drop it once none is pending).
 */
export const moveMergedSessions = internalMutation({
  args: { from: v.id("priorities"), into: v.id("priorities"), step_keys: v.optional(v.record(v.string(), v.string())), after: v.number(), scope: v.optional(v.object({ user_id: v.id("users"), workspace: v.string() })) },
  handler: async (ctx, args): Promise<void> => {
    const { next, into } = await moveMergedPage(ctx, args.from, args.into, args.after, args.scope);
    if (next !== null) await ctx.scheduler.runAfter(0, self.moveMergedSessions, { from: args.from, into, after: next, ...(args.scope ? { scope: args.scope } : {}) });
  },
});

/** A merge's sessions: the first page now, the rest by scheduled runs. */
export async function moveMergedSessionsNow(ctx: { db: any; scheduler: any }, from: Id<"priorities">, into: Id<"priorities">, scope?: { user_id: Id<"users">; workspace: string }): Promise<void> {
  const page = await moveMergedPage(ctx, from, into, 0, scope);
  if (page.next !== null) await ctx.scheduler.runAfter(0, self.moveMergedSessions, { from, into: page.into, after: page.next, ...(scope ? { scope } : {}) });
}

/**
 * Moves sessions between priorities and then counts again, from the index,
 * every priority a session moved to or from, so a count that drifted heals:
 * in any workspace (a session made private leaves a team priority from the
 * personal pass), and whoever owns it (a teammate's session leaves its
 * owner's priority). A move is the pass's unless `set_by`
 * says who else made it (a merge carries the session's own), and in the
 * session's own workspace unless `across` says it files it onto another's
 * (prioritySessionVisibility placedAcrossWorkspaces).
 */
export function sessionMover(ctx: { db: any }) {
  const moved = new Map<Id<"priorities">, number>();
  const move = async (conv: Doc<"conversations">, to: Id<"priorities"> | undefined, set_by?: Doc<"conversations">["priority_set_by"], across = false) => {
    if (conv.priority_id) moved.set(conv.priority_id, (moved.get(conv.priority_id) ?? 0) - 1);
    if (to) moved.set(to, (moved.get(to) ?? 0) + 1);
    // A milestone key left from before milestones went (pl-1199) goes with any move.
    await ctx.db.patch(conv._id, { priority_id: to, priority_step_key: undefined, priority_set_by: to ? set_by : undefined, priority_across: (to && across) || undefined });
  };
  const recount = async () => {
    for (const [id, delta] of moved) {
      const row: Doc<"priorities"> | null = await ctx.db.get(id);
      if (!row) continue;
      const held = (await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", id)).take(SESSION_COUNT_CAP + 1)).length;
      const capped = held > SESSION_COUNT_CAP;
      const session_count = capped ? Math.max(SESSION_COUNT_CAP, (row.session_count ?? 0) + delta) : held;
      if (session_count !== row.session_count || capped !== !!row.session_count_capped) {
        await ctx.db.patch(id, { session_count, session_count_capped: capped || undefined });
      }
    }
  };
  return { move, recount };
}
