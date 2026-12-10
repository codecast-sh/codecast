// A task page's decisions: every decision bound to one task that the viewer may read, whoever it was asked of, open ones
// and its last settled ones. The page draws them as its answer card and its settled fold (web TaskDecisions). The other
// decision feeds leave out a change held at a team's gate: the viewer's queue holds only what was asked of them, the
// line feed only problems' and trials' decisions, and the team's list only rows that are not a run's (ct-108164). Rows
// read the same as every other decision feed's (decisionRowsForViewer).
import { query } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "./_generated/dataModel";
import { canAccessTask } from "./lib/access";
import { userMayRead } from "./lib/decisionAccess";
import { currentDecisions } from "./lib/superseded";
import { decisionRowsForViewer, withLiveSession } from "./sessionDecisions";
import { inQueueAsTheQueueSays } from "./decisionTeamList";

type Ctx = { db: any };
type DecisionRow = Doc<"session_decisions">;

/** Open decisions one task carries at most, and settled ones per status: a task asks a handful. */
const OPEN_CAP = 50;
const SETTLED_CAP = 25;

/** The rows the task page lists for one task, before the per-viewer stamps. */
export async function taskDecisionsCore(ctx: Ctx, userId: Id<"users">, taskId: Id<"tasks">): Promise<DecisionRow[]> {
  const task = await ctx.db.get(taskId);
  if (!task || !(await canAccessTask(ctx as any, userId, task))) return [];
  const read = (status: string, cap: number): Promise<DecisionRow[]> =>
    ctx.db.query("session_decisions").withIndex("by_task", (q: any) => q.eq("task_id", taskId).eq("status", status)).order("desc").take(cap);
  const rows = [
    ...(await read("pending", OPEN_CAP)),
    ...(await read("answered", SETTLED_CAP)),
    ...(await read("dismissed", SETTLED_CAP)),
    ...(await read("withdrawn", SETTLED_CAP)),
  ].filter((d) => !d.trial);
  const out: DecisionRow[] = [];
  for (const d of rows) if (await userMayRead(ctx, userId, d)) out.push(d);
  return out;
}

export const listForTask = query({
  args: { task_id: v.id("tasks") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const rows = await taskDecisionsCore(ctx, userId, args.task_id);
    const standing = await withLiveSession(ctx, await currentDecisions(ctx, rows));
    return decisionRowsForViewer(ctx, userId, standing, (r) => inQueueAsTheQueueSays(ctx, r, userId));
  },
});
