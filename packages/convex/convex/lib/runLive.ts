// Whether a run is still going (docs/architecture/changes.md CH10). A leaf.
import type { Doc } from "../_generated/dataModel";
import { LIVE_RUN_STATUSES } from "./parkedWake";

type Run = Doc<"workflow_runs">;

/** A gate card taken back with `cast decide cancel`: its run's runner sends the run back to the station that presents the card (runner.ts pollGate). */
export const GATE_PRESENT_AGAIN = "gate withdrawn: back to the presenter";

export const runLive = (run: Pick<Run, "status">): boolean => (LIVE_RUN_STATUSES as readonly string[]).includes(run.status);

/** The live runs under one key, newest first, off an index that ends in `status`: a row holds every station's output, so no ended one is read. */
export async function liveRunsBy(ctx: { db: any }, index: "by_repository_branch_status" | "by_task_status", key: Partial<Pick<Run, "repository" | "branch" | "task_id">>): Promise<Run[]> {
  const found: Run[][] = await Promise.all(LIVE_RUN_STATUSES.map((status) =>
    ctx.db.query("workflow_runs").withIndex(index, (q: any) => Object.entries(key).reduce((at, [field, value]) => at.eq(field, value), q).eq("status", status)).collect()));
  return found.flat().sort((a, b) => b._creationTime - a._creationTime);
}
