// What the Deploys page asks for once a minute while it is on screen, never subscribed to (deploys.md DP21): the runs'
// signs of life and a repository's own merge queue. What changes when someone acts rides workflow_runs.shippingRuns.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import type { MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import { action, query } from "./functions";
import { workspaceGrantsAccess } from "./lib/access";
import { PULSE_RUNS, shipPulseCore } from "./lib/shipPulse";
import { readMergeQueue } from "./lib/shipQueue";
import { workspaceOfArgs } from "./lib/workspaceArg";
import { stationSession } from "./workflow_runs";

/** The runs are read by status alone, so a run of another flow may ride along; the page reads only the ones it draws. */
export const shipPulse = query({
  args: { team_id: v.optional(v.id("teams")), workspace: v.optional(v.string()) },
  handler: async (ctx, args): Promise<ShipPulse | null> => {
    const userId = await getAuthUserId(ctx);
    const workspace = workspaceOfArgs(args);
    if (!userId || !(await workspaceGrantsAccess(ctx, userId, workspace))) return null;
    const runs = await ctx.db
      .query("workflow_runs")
      .withIndex("by_workspace_status_updated", (q: any) => q.eq("workspace", workspace).eq("status", "running"))
      .order("desc")
      .take(PULSE_RUNS);
    return shipPulseCore(ctx, userId, runs, (ref, run) => stationSession(ctx, ref, run), Date.now());
  },
});

/** A repository's own merge queue, read from GitHub for a viewer who may read that repository. */
export const shipQueue = action({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<MergeQueueRead> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { state: "no_access", at: Date.now(), why: "Sign in to read it" };
    return readMergeQueue(ctx, userId, args.repository);
  },
});
