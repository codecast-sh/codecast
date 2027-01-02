// `cast workflow resume`: a failed line run, or an approved one whose merge was
// left to a person, tried again from a station of its graph, now, or once its
// own machine has a free run slot (a queued resume, which the line's sweep
// carries out ahead of new starts: orgLine.planSweep).
import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { tookPastStart } from "@codecast/shared/contracts/runStart";
import { mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { trialProjectOf } from "./lineTrial";
import { repinRunForResume } from "./flowVersions";
import { canReadRun, ownsRun, resumeRunAt } from "./workflow_runs";
import { goesOnRefusal } from "./lib/changeLock";
import { keptForRecords, runMachine } from "./lib/runMachine";
import { resumableRun } from "./lib/runHold";
import { ownDevice } from "./lib/ownDevice";
import { placeName } from "./lib/runDevicePlace";
import { PUSH_NEED, cannotPush, landsChange } from "./lib/pushAccess";
import { runWorkflowOf } from "./lib/runGraph";
import { askedCheckout } from "./runPlacement";

type Ctx = { db: any };

/** Why a run that still has its change to land waits rather than resumes on `machine`, or null: the repository refuses that
 *  machine's pushes (lib/pushAccess), and a resume goes on there. One whose change is landed already goes on. */
export async function resumeCannotLand(ctx: Ctx, run: Doc<"workflow_runs">, at: string, machine: string): Promise<string | null> {
  const device: any = await ownDevice(ctx, run.user_id, machine);
  // Read first, as most machines never said no: the run's repository and graph are more to read.
  if (!device?.git_plane?.some((g: any) => g.push_ok === false)) return null;
  const origin = (await askedCheckout(ctx, device, run.user_id, run.project_path)) ?? run.flow_repository;
  if (!cannotPush(device, [PUSH_NEED], origin)) return null;
  const landed = (run.node_statuses ?? []).some((n) => n.status === "completed" && n.outcome === "success" && landsChange([{ id: n.node_id }]));
  if (landed && !landsChange([{ id: at }])) return null;
  return landsChange((await runWorkflowOf(ctx as any, run))?.nodes) ? `${placeName(device)} cannot push to ${origin}, so the run could never land its change there` : null;
}

/**
 * `cast workflow resume <task> --at <station>`: a failed run tried again from a station of its graph, on its own
 * branch, once its lead has fixed what failed it. The owner resumes it, as with reask. The run keeps what it made, and
 * a resume is a new attempt: the visits the earlier attempt used, the cap that stops a loop within one attempt, count
 * again from now (`visits_reset_at`, which the runner reads). The caller checks the station against the graph the run
 * will read (as it is now, which the stored workflow may predate). A trial problem resumes under its trial's limits
 * (cast line trial rerun <task> --at). An approved run whose merge station left the merge to a person (the switch was
 * off, the day's limit used) resumes the same way, at its merge station.
 */
export async function resumeFailedRunCore(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs">, at: string, opts: { check?: boolean; currentFlow?: boolean; queue?: boolean } = {}, now = Date.now()) {
  const run = await ctx.db.get(runId);
  if (!run || !(await canReadRun(ctx, userId, run))) throw new ConvexError("Run not found");
  if (!(await ownsRun(ctx, userId, run))) throw new ConvexError("Only the run's owner resumes it");
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  const over = await goesOnRefusal(ctx, run, task, at.trim());
  if (over) throw new ConvexError(`${over}, so this run is not resumed`);
  if (task && (await trialProjectOf(ctx, task))) throw new ConvexError(`${task.short_id} is a trial problem: cast flow trial rerun ${task.short_id} --at <station> resumes it under the trial's budget`);
  if (!resumableRun(run)) throw new ConvexError(`The run is ${run.status}: only a failed run, or an approved one whose merge was left to a person, is resumed at a station (a run waiting on a decision is asked again with cast workflow reask)`);
  const node = at.trim();
  if (!node) throw new ConvexError("Name the station to resume at");
  const machine = await runMachine(ctx, run);
  if (!machine) throw new ConvexError("The run names no machine to pick it up");
  // Queued, it waits until the machine is released (orgLine.planQueuedResumes).
  const kept = opts.queue ? null : await keptForRecords(ctx, run.user_id, machine);
  if (kept) throw new ConvexError(`${kept}. Add --queue to resume it once the machine is released, or start a new run on another machine`);
  const stuck = opts.queue ? null : await resumeCannotLand(ctx, run, node, machine);
  if (stuck) throw new ConvexError(`${stuck}. Add --queue to resume it once the machine can push, or start a new run on another machine`);
  // A run reads the flow versions it started on, resume included; --current-flow moves it onto the current ones first
  // (a queued resume moves when it resumes, onto the versions current then).
  if (opts.currentFlow) await repinRunForResume(ctx, run, node, { check: opts.check || opts.queue });
  // A run no runner took past its start starts again from the top, whatever station is named (resumeRunAt).
  const from_start = !tookPastStart(run);
  if (opts.check) return { run_id: run._id, task: task?.short_id ?? null, resumed_at: node, queued: false, from_start };
  // --queue: the line's sweep resumes it once its own machine has a free run slot, ahead of new starts (orgLine.planSweep).
  if (opts.queue) {
    // The sweep reads the machine off the run; one no runner claimed had it only from its command or its last station.
    await ctx.db.patch(run._id, { runner_device: machine, resume_queued: { at: node, ...(opts.currentFlow ? { current_flow: true } : {}), by: userId, since: now }, updated_at: now });
    return { run_id: run._id, task: task?.short_id ?? null, resumed_at: node, queued: true, from_start };
  }
  await resumeRunAt(ctx, userId, run, node, now, { newAttempt: true });
  return { run_id: run._id, task: task?.short_id ?? null, resumed_at: node, queued: false, from_start };
}

/**
 * A queued resume (resumeFailedRunCore's `queue`), carried out by the line's sweep once the run's machine has a free
 * slot; on a machine kept for its records, or one its repository refuses, it stays queued. It no longer applies to a run that moved since (resumed
 * some other way, or its change or problem closed), or whose change another run is shipping by now: the queue is
 * cleared and nothing starts. A current flow that lost the station also clears it, and the run stays failed.
 */
export async function resumeQueuedRun(ctx: Ctx, runId: Id<"workflow_runs">, now = Date.now()): Promise<string | null> {
  const run: Doc<"workflow_runs"> | null = await ctx.db.get(runId);
  const queued = run?.resume_queued;
  if (!run || !queued) return null;
  const machine = await runMachine(ctx, run);
  if (machine && (await keptForRecords(ctx, run.user_id, machine))) return null;
  if (machine && (await resumeCannotLand(ctx, run, queued.at, machine))) return null;
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  const drop = async () => { await ctx.db.patch(run._id, { resume_queued: undefined }); return null; };
  if (!resumableRun(run) || !machine || (await goesOnRefusal(ctx, run, task, queued.at))) return drop();
  if (queued.current_flow) {
    try {
      await repinRunForResume(ctx, run, queued.at);
    } catch {
      return drop();
    }
  }
  await resumeRunAt(ctx, queued.by, run, queued.at, now, { newAttempt: true });
  return String(run._id);
}

export const resumeFromCli = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), at: v.string(), check: v.optional(v.boolean()), current_flow: v.optional(v.boolean()), queue: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    return resumeFailedRunCore(ctx, auth.userId, args.run_id, args.at, { check: args.check, currentFlow: args.current_flow, queue: args.queue });
  },
});

/** The app's Resume on a stop the run names a station for (the personal Ship's Landing unknown and Land cut off, at
 *  `land`): the signed-in person resumes their own run, as `cast workflow resume --at` does (resumeFailedRunCore). */
export const resume = mutation({
  args: { run_id: v.id("workflow_runs"), at: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new ConvexError("Not signed in");
    return resumeFailedRunCore(ctx, userId, args.run_id, args.at);
  },
});
