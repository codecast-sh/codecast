// The line's queued resumes (cast workflow resume --queue, an incident's close, a machine's death): planned ahead of new
// starts in each pass of the line's sweep (orgLine.planSweep) and carried out one by one (orgLine.sweep).
import { internalMutation } from "./functions";
import { recordsMachines } from "./lib/recordsHold";
import { runMachine } from "./lib/runMachine";
import { runnerLeft } from "./lib/access";
import { isTaskUnblocked } from "./taskWaits";
import { resumeCannotLand, resumeQueuedRun } from "./failedRunResume";
import { standsForTask } from "./flowStops";
import { lineSlotOf, linesRunIn, MAX_STARTS_PER_SWEEP, slotStillFree } from "./orgLine";
import { lineLoadFor, type LineLoads, type RunPlace } from "./lib/lineLoad";
import { flowRepository } from "./lib/flowRoute";
import { readOnce, readOnlyPass } from "./lib/ownDevice";
import { pathUnderRoot } from "@codecast/shared/contracts";

type Ctx = { db: any };

const QUEUED_RESUMES_READ = 200;
/** A run no runner claimed that waited this long is old work: it resumes in a pass of its own (resumeOldCore). */
export const OLD_RESUME_MS = 24 * 60 * 60_000;
const isOld = (run: any, now: number) => !run.runner_device && now - run.resume_queued.since > OLD_RESUME_MS;

/** The machine a queued run resumes on. None while that machine is kept for its records, where nothing starts by itself
 *  (lib/recordsHold.ts): the run stays queued until the reservation ends. None while the repository refuses that
 *  machine's pushes and the run has yet to land (resumeCannotLand). None either once the run's person has left its team (runnerLeft), so such a run is not planned at all and never stands in front of the others. */
async function resumeMachine(ctx: Ctx, run: any): Promise<string | undefined> {
  if (await runnerLeft(ctx, run)) return undefined;
  const device = await runMachine(ctx, run);
  if (!device || (await recordsMachines(ctx, run.user_id)).has(device)) return undefined;
  return (await resumeCannotLand(ctx, run, run.resume_queued.at, device)) ? undefined : device;
}

/**
 * Failed runs queued to resume (cast workflow resume --queue), oldest first, each on its own machine while that
 * machine has a free slot. They plan before any new start in the pass and take its slots: finishing work comes before
 * starting it. A team whose live flow is off resumes nothing, as it starts nothing; a hold is for the flow's new runs, so
 * work queued to resume goes on through one. Flows or Org off (linesRunIn) holds every line's queued resume until both
 * are on again. Only a machine that offers the line's checkout (a pool slot) takes a queued resume. A run a person
 * started by hand on a machine with a line slot resumes there, counted from that machine's slot (queuedPlace); one
 * outside any line resumes at once. `old` plans the old work alone, which every other pass leaves to it.
 */
export async function planQueuedResumes(ctx: Ctx, now: number, roles: any[], loads: LineLoads, featureOn: Map<string, boolean>, flowsByTeam: Map<string, any>, old = false): Promise<Array<{ run_id: string; device: string }>> {
  const queued: any[] = await ctx.db.query("workflow_runs").withIndex("by_resume_queued", (q: any) => q.gt("resume_queued.since", 0)).take(QUEUED_RESUMES_READ);
  const out: Array<{ run_id: string; device: string }> = [];
  const flowReads = readOnlyPass(ctx);
  for (const run of queued) {
    if (out.length >= MAX_STARTS_PER_SWEEP) break;
    if (isOld(run, now) !== old || (old && !(await stillWanted(ctx, run)))) continue;
    const device = await resumeMachine(ctx, run);
    if (!device) continue;
    const role = run.org_role_id ? roles.find((r) => String(r._id) === String(run.org_role_id)) : null;
    // Outside any line (a person's Ship): it resumes now, on its own machine, as `cast workflow resume` would, and
    // never stands in the queue ahead of runs a line carries out.
    if (!(await inLineScope(ctx, run, role, device))) {
      out.push({ run_id: String(run._id), device });
      continue;
    }
    // A line's run waits while Flows or Org is off, as the line's starts do, and resumes from the queue once both are on.
    if (!(await linesRunIn(ctx, queuedScope(run, role), featureOn))) continue;
    if (run.org_role_id && role?.status !== "active") continue;
    const flow = flowsByTeam.get(String((role ?? run).team_id ?? ""));
    if (flow && !flow.on) continue;
    if (!role) {
      if (!out.some((o) => o.device === device) && (await slotStillFree(ctx, null, queuedPlace(run, device)))) out.push({ run_id: String(run._id), device });
      continue;
    }
    // Keep the original placement even when the flow now names another repository.
    const repository = await repositoryOfRun(flowReads, role, run, device);
    const load = await lineLoadFor(ctx, role, now, loads, roles, { repository });
    const slot = load.pool?.slots.find((s) => s.device === device);
    if (repository && slot && !pathUnderRoot(run.project_path ?? "", slot.root)) continue;
    if (!slot || slot.runs - slot.working <= 0) continue;
    slot.working++;
    out.push({ run_id: String(run._id), device });
  }
  return out;
}

/** Whether old work may go on: while it waited its problem was not closed, taken by a newer run, or parked behind a blocker. */
const stillWanted = async (ctx: Ctx, run: any): Promise<boolean> =>
  !run.task_id || ((await standsForTask(ctx, run)) && (await isTaskUnblocked(ctx as any, await ctx.db.get(run.task_id))));

/** Resumes the oldest old run that can go on, one a pass: days of them would otherwise start together (ct-117625). */
export async function resumeOldCore(ctx: Ctx, now = Date.now()): Promise<string | null> {
  const flows: any[] = await ctx.db.query("live_flows").collect();
  const [next] = await planQueuedResumes(ctx, now, await ctx.db.query("org_roles").collect(), new Map(), new Map(), new Map(flows.map((f) => [String(f.team_id ?? ""), f])), true);
  return next ? resumePlanned(ctx, next.run_id, now) : null;
}

export const resumeOld = internalMutation({ args: {}, handler: (ctx): Promise<string | null> => resumeOldCore(ctx) });

/** The repository the run was placed in, not the flow's current choice. Older runs read the checkout they already
 *  stand in, using the resolved machine even when no runner has claimed its command yet. */
async function repositoryOfRun(ctx: Ctx, role: any, run: any, device: string): Promise<string | undefined> {
  if (run.flow_repository || !run.workflow_id) return run.flow_repository;
  const named = flowRepository(await readOnce(ctx, `flow:${run.workflow_id}`, () => ctx.db.get(run.workflow_id)));
  return named && ((await lineSlotOf(ctx, role, queuedPlace(run, device)))?.slot.origin ?? named);
}

/** Where a queued run's lines would run: its role's workspace, else its own. */
const queuedScope = (run: any, role: any) => role ?? { team_id: run.team_id, scope_user_id: run.team_id ? undefined : run.user_id };

/** Whether a run's queued resume is a line's to carry out, whether or not lines run now: its role still exists or, for
 *  a run no role started, its machine offers a line slot for its checkout. */
async function inLineScope(ctx: Ctx, run: any, role: any, device: string): Promise<boolean> {
  return run.org_role_id ? !!role : !!(await lineSlotOf(ctx, null, queuedPlace(run, device)));
}

/** A queued run's own machine (runMachine: a run no runner claimed names it in its command alone) and checkout, under the
 *  account the run belongs to: the machine's own, which for a role's run on the team's pool is not the role's runner. */
const queuedPlace = (run: any, device: string): RunPlace => ({ device, user: String(run.user_id), project_path: run.project_path ?? "" });

/** One planned resume, checked again: still queued, and, for a line's run, lines still on and its machine's slot still
 *  free (slotStillFree); a run outside any line counts no slot (planQueuedResumes). */
export async function resumePlanned(ctx: Ctx, runId: string, now = Date.now()): Promise<string | null> {
  const run = await ctx.db.get(runId);
  const role = run?.org_role_id ? await ctx.db.get(run.org_role_id) : null;
  const device = run?.resume_queued ? await resumeMachine(ctx, run) : undefined;
  if (!device) return null;
  if (!(await inLineScope(ctx, run, role, device))) return resumeQueuedRun(ctx, run._id, now);
  if (!(await linesRunIn(ctx, queuedScope(run, role), new Map()))) return null;
  if (!(await slotStillFree(ctx, role, queuedPlace(run, device), role ? await repositoryOfRun(ctx, role, run, device) : undefined))) return null;
  // Named from the start, as a placed run is (createFromCli), so the machine's slot counts it before a runner claims it.
  if (!run.runner_device) await ctx.db.patch(run._id, { runner_device: device });
  return resumeQueuedRun(ctx, run._id, now);
}
