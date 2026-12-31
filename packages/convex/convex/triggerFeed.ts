// The web app's live trigger feed. A window reads its whole roster once
// (agentTasks.webList), then watches only what was touched since: a busy
// account arms thousands of triggers and one of them fires, skips or changes
// about every second, and a live query of all of them read and sent every row
// again each time (3,850 documents and 7.7 MB, 77 times a minute, Dec 30).
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { query } from "./functions";
import { withResolvedRunConversations } from "./agentTasks";

export const webListChanged = query({
  args: {
    // Server time (agent_tasks.touched_at). Clients round it, so an account's
    // windows ask for the same stretch and share one cached answer.
    since: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const [touched, departed] = await Promise.all([
      ctx.db.query("agent_tasks").withIndex("by_user_touched", (q) => q.eq("user_id", userId).gt("touched_at", args.since)).collect(),
      ctx.db.query("agent_task_departures").withIndex("by_user_departed", (q) => q.eq("user_id", userId).gt("departed_at", args.since)).collect(),
    ]);
    return {
      rows: await withResolvedRunConversations(ctx, userId, touched),
      // Deleted, or handed to another account. The client asks for each by id.
      departed: departed.map((d) => ({ id: String(d.task_id), at: d.departed_at })),
    };
  },
});
