// The settle a linked task's change schedules (lib/priorityLinks
// linkedTaskMoved): it reads the workspace's priorities outside the task
// write, so a task write never conflicts with a pass writing a priority.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { settleLinkedTask as settle } from "./lib/priorityLinks";

export const settleLinkedTask = internalMutation({
  args: { taskId: v.id("tasks"), planIds: v.array(v.id("plans")) },
  handler: async (ctx, args) => settle(ctx, args.taskId, args.planIds),
});
