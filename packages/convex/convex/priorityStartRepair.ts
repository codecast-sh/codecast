// One-off repair: sessions a person started from a task a priority links,
// made before lib/taskLaunch stopped nesting such a session as a worker of the
// plan's maker (resolveWorkerParentConversation `personStart`). Each named
// session leaves its parent, as one the fixed Start makes never had one, and
// its task files it under the priority (lib/priorityLinks linkFromTask). A
// `cast task start --spawn` worker looks the same on the row, so only sessions
// known to be a person's Start are named. A second run changes nothing.
// Run it after deploy.sh, dry run first:
//   packages/convex/run.sh priorityStartRepair:run '{"sessions":["<conversation id>"]}'
//   packages/convex/run.sh priorityStartRepair:run '{"sessions":["<conversation id>"],"dryRun":false}'
// Delete this file once it has run.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { linkFromTask, startsOnPriority } from "./lib/priorityLinks";

export const run = internalMutation({
  args: { sessions: v.array(v.id("conversations")), dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { sessions, dryRun = true }) => {
    const out: Array<{ session: string; result: string }> = [];
    for (const id of sessions) {
      const conv = await ctx.db.get(id);
      const task = conv?.active_task_id ? await ctx.db.get(conv.active_task_id) : null;
      const why = !conv || !task ? "no task"
        : !conv.is_subagent || conv.runs_in_parent || conv.spawned_by_conversation_id ? "not a nested Start"
        : !(await startsOnPriority(ctx, conv.user_id, { task })) ? "no priority links its task"
        : null;
      if (why || dryRun) {
        out.push({ session: String(id), result: why ?? "would repair" });
        continue;
      }
      await ctx.db.patch(id, { parent_conversation_id: undefined, is_subagent: undefined });
      const linked = await linkFromTask(ctx, (await ctx.db.get(id))!, task!);
      await ctx.scheduler.runAfter(0, internal.sessionOwnership.reconcileHold, { conversation_id: id });
      out.push({ session: String(id), result: linked ? "repaired" : "unnested, not linked" });
    }
    return { dryRun, out };
  },
});
