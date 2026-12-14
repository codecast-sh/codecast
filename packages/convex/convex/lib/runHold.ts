// When a run holds a problem (the-line-end-to-end.md LE16). A task's workflow_run_id names the run that speaks for
// it, and the readers that would ground, ground again or quietly close an open problem pass over one that names a run
// (lineGround's isUngroundedCause and regroundWhenRegrouped, liveFlowQuiet.closesQuiet), as do the line's and the live
// flow's candidates. A run that was over still named the problem it left open, so a problem a run parked as needing
// no change was never read again however much it grew, and the quiet close dropped it on that verdict: ct-59964 went
// from 1 finding to 23 that way (ct-110420). So an open problem lets go of a run that can no longer act on it, where
// it comes to be open with one: at the run's end (workflow_runs.settleRunTask) and on every move back to open
// (tasks.afterStatusMove).
//
// A run can still act while it is live, or while a resume can pick it up at a station of its graph: a failed run, or
// an approved one whose merge was left to a person (failedRunResume.ts). At its own run's end a problem the line would
// start again at once (orgLine.isReadyCause: ready, with a goal it serves) keeps the run, since the next run would meet
// what this one met: the line's Unproven station puts a problem it could not prove back to open while its run holds
// it, for a person to send back (`cast line requeue`) once the miss can be shown. One that serves no goal lets go,
// since admission passes it by and ground would park it again. Any other move back to open (a person's, a blocker's,
// the line's own reopen after a ship or a quiet close) starts the problem over, whatever ground said. A trial problem
// keeps its run: the trial reads its cards, stops and reruns through it.
import type { Doc, Id } from "../_generated/dataModel";
import { endedFailing, endedUnmerged, type LineRunStations } from "@codecast/shared/contracts/changeCard";
import { readyWithGoal } from "@codecast/shared/contracts/goalsBrief";
import { LIVE_RUN_STATUSES } from "./parkedWake";
import { patchTask } from "./taskWrite";
import { trialProjectOf } from "./trialDecision";

/** What letting go of a run clears on its problem: the run, and the block its failure left. */
export const RUN_RELEASED = { workflow_run_id: undefined, execution_status: undefined, execution_concerns: undefined } as const;

type HeldRun = { status: string } & LineRunStations;

/** A run that is over and can still be resumed at a station of its graph (the runs failedRunResume.ts takes). */
export const resumableRun = (run: HeldRun): boolean => endedFailing(run) || endedUnmerged(run);

/** Whether a run can still act on the problem bound to it. A run that is gone cannot. */
export const runHolds = (run: HeldRun | null | undefined): boolean =>
  !!run && ((LIVE_RUN_STATUSES as readonly string[]).includes(run.status) || resumableRun(run));

/** The run whose end makes or leaves its problem open, as its end reports it (the stored row may not say so yet). */
export type RunEnd = HeldRun & { _id: Id<"workflow_runs"> };

/**
 * An open problem lets go of a run that can no longer act on it. A run's `end` settles only the problem bound to it,
 * and one the line would start again keeps it. Whether it let go.
 */
export async function releaseEndedRun(ctx: { db: any }, taskId: Id<"tasks">, now: number, end?: RunEnd): Promise<boolean> {
  const task: Doc<"tasks"> | null = await ctx.db.get(taskId);
  if (!task?.workflow_run_id || task.status !== "open" || task.source !== "signal") return false;
  if (end && (String(end._id) !== String(task.workflow_run_id) || readyWithGoal(task))) return false;
  const run: HeldRun | null = end ?? (await ctx.db.get(task.workflow_run_id));
  if (runHolds(run) || (await trialProjectOf(ctx, task))) return false;
  await patchTask(ctx, task, { ...RUN_RELEASED, updated_at: now });
  return true;
}
