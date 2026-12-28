// The command that hands a run to a daemon, which executes it with `cast workflow run-daemon`. A leaf, so the resource
// report can start a waiting run (lib/waitingRuns.ts) without loading the run module.
import type { Id } from "../_generated/dataModel";

export async function insertRunCommand(ctx: { db: any }, userId: Id<"users">, runId: Id<"workflow_runs">, o: { slug?: string; device?: string; now: number }): Promise<void> {
  await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "run_workflow",
    args: JSON.stringify({ workflow_run_id: runId, ...(o.slug ? { workflow_slug: o.slug } : {}) }),
    ...(o.device ? { target_device_id: o.device } : {}),
    created_at: o.now,
  });
}
