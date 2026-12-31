// How a run gets its change (docs/architecture/changes.md CH7, CH8): when it is created, or never.
import { isBelowMinimum } from "@platform/flags";
import { flowRunAttr } from "@codecast/shared/contracts/flowPool";
import { CHANGE_MIN_CLI, graphForOlderRunner, type ChangeSource } from "@codecast/shared/contracts/codeChange";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import type { Doc, Id } from "../_generated/dataModel";
import { resolveWorkspaceKey } from "./accessKeys";
import { branchKey, branchOfRun, defaultBranchesOf, onBranch, repositoryOfRun } from "./changeBranch";
import { onlyStarted } from "./anyMachine";
import { carrierFor } from "./changeCarrier";
import { holderOf, isCurrent, looseRunRefusal, overFor } from "./changeGate";
import { branchRunRefusal, currentRunRefusal } from "./changeLock";
import { changeOpen, changeRefusal, isDropped, requireChange, type CodeChange } from "./codeChangeRead";
import { isNotRecorded, mints, moveBranch, resolveChange, setTask, takeBranch, type ResolveChangeArgs } from "./codeChangeWrite";
import { normalizeRepository } from "./gitRefs";
import { shipsChange, sourceOf, takesChange } from "./runGraph";
import { runLive } from "./runLive";
import { machineToRun } from "./runMachine";

type Ctx = { db: any; scheduler?: any; runMutation?: any };
type Run = Doc<"workflow_runs">;
type Task = Doc<"tasks">;
type Graph = Pick<Run, "workflow_id" | "graph_version_id" | "flow_versions">;

/** What a start says of its change (`/cli/workflow-runs/create`): the one it names, or what finds or makes it here. */
export type RunChangeArgs = { change_id?: string; branch?: string; repository?: string; pr_number?: number; source?: ChangeSource; find?: ResolveChangeArgs; needs_task?: boolean };
/** What the run is made with. The task is the change's, or its carrier, when the start named none and the flow needs one. */
export type RunStart = { change: CodeChange | null; task: Task | null; fields: Partial<Pick<Run, "change_id" | "branch" | "repository">> };

const conflict = (said: string) => changeRefusal("CONFLICT", said);

/** The change a start takes, or null for one that goes on without. Any refusal but "changes are not recorded" stops the start. */
async function changeOfStart(ctx: Ctx, userId: Id<"users">, says: RunChangeArgs, on: { graph: Graph; knows: boolean }, now: number): Promise<CodeChange | null> {
  if (says.change_id) {
    if (!(await shipsChange(ctx, on.graph))) return null;
    const change = await requireChange(ctx, userId, says.change_id);
    if (!on.knows) throw conflict(`The codecast on the machine that would run ${change.short_id} does not know changes. Run cast update there, or ship from another machine`);
    return change;
  }
  if (!says.find || !on.knows || !(await takesChange(ctx, on.graph))) return null;
  // The run's own repository, when the change's start names none: it decides whether its changes are recorded.
  return resolveChange(ctx, userId, { ...says.find, repository: says.find.repository ?? says.repository }, now).then((r) => r.change, (error) => {
    if (isNotRecorded(error)) return null;
    throw error;
  });
}

/**
 * What a new run ships (rule 2), inside the mutation that inserts it. The change it names or is found one gets its
 * branch here, and is refused while its current run is live (rule 7). A run with none ships as before changes, but not
 * from a branch a change has (rule 5). No start goes on without the change it could not take. A live run on the branch
 * stops it only where changes have a say: on a branch no change ever had, with none recorded, two runs may go at once as
 * they always could.
 */
export async function startOfRun(ctx: Ctx, userId: Id<"users">, says: RunChangeArgs, task: Task | null, on: { graph: Graph; knows: boolean; repository?: string; workspace: string }, now: number): Promise<RunStart> {
  let change = await changeOfStart(ctx, userId, says, on, now);
  const repository = says.repository ? normalizeRepository(says.repository) : change?.repository ?? on.repository;
  const branch = branchKey(says.branch, await defaultBranchesOf(ctx, { repository, workspace: change?.workspace ?? on.workspace }));
  const fields = { ...(says.branch?.trim() ? { branch: branchOfRun({ branch: says.branch })! } : {}), ...(repository ? { repository } : {}) };
  const ships = !!change || (await shipsChange(ctx, on.graph));
  const at = branch ?? (change && changeOpen(change) ? change.branch : undefined);
  const oneAtATime = async () => !!change || (await mints(ctx, repository)) || !!(await holderOf(ctx, repository!, at!));
  const busy = (change && (await currentRunRefusal(ctx, change))) ?? (ships && repository && at && (await oneAtATime()) ? await branchRunRefusal(ctx, repository, at) : null);
  if (busy) throw conflict(busy);
  if (!change) {
    const loose = ships && repository && branch ? await looseRunRefusal(ctx, { user_id: userId, created_at: now, workspace: on.workspace, repository, branch }) : null;
    if (loose) throw conflict(loose);
    return { change: null, task, fields };
  }

  if (isDropped(change)) throw conflict(`${change.short_id} was dropped. Start another change from a new branch: git switch -c <new-name>`);
  if (task?.carrier_of && String(task.carrier_of) !== String(change._id)) throw conflict(`${task.short_id} carries another change's run`);
  // One that has landed takes nothing new: the run only sees its deploy through.
  if (changeOpen(change)) {
    if (at && repository) change = await takeBranch(ctx, change, { repository, branch: at }, now);
    if (task && !task.carrier_of) {
      if (change.task_id && String(change.task_id) !== String(task._id)) throw conflict(`${change.short_id} is for another task than ${task.short_id}. Move it with \`cast change link ${change.short_id} --task ${task.short_id}\`, or start another change`);
      change = await setTask(ctx, change, task, now);
    }
  }
  const own: Task | null = task ?? (change.task_id ? await ctx.db.get(change.task_id) : null);
  // Its task speaks for it as for any run on that task. A closed one stays closed: the run is finishing a landing.
  const speaks = own && (own === task || (!isTerminalTaskStatus(own.status) && (await resolveWorkspaceKey(ctx, own)) === change.workspace)) ? own : null;
  const source = await sourceOf(ctx, on.graph);
  const needsTask = says.needs_task || (!!source && !/\bchange\b/.test(flowRunAttr(source, "takes") ?? ""));
  return { change, task: speaks ?? (needsTask ? await carrierFor(ctx, change, now) : null), fields: { ...fields, change_id: change._id, ...(change.repository ? { repository: change.repository } : {}), ...(fields.branch || !change.branch ? {} : { branch: change.branch }) } };
}

/** The change names its new run, in the write that inserts it: whatever ran it before is over. */
export async function runStarted(ctx: Ctx, change: CodeChange, runId: Id<"workflow_runs">, now: number): Promise<void> {
  await ctx.db.patch(change._id, { current_run: runId, started_at: change.started_at ?? now, updated_at: now });
}

/**
 * Why a run that reports must stop, or null. One with a change stops when it is not the change's current run, when the
 * change was dropped, or on another branch than the change's; the first branch it says is the change's from then on. One
 * without stops when it first says a branch a change has (rule 5).
 */
export async function reportRefusal(ctx: Ctx, run: Run, reported: string | undefined, now: number): Promise<string | null> {
  const fresh = !!reported && branchOfRun({ branch: reported }) !== branchOfRun(run);
  if (!run.change_id) return fresh && (await shipsChange(ctx, run)) ? looseRunRefusal(ctx, { ...run, branch: reported }) : null;
  const change: CodeChange | null = await ctx.db.get(run.change_id);
  if (!change) return "The change this run ships is gone";
  if (!isCurrent(run, change) || isDropped(change)) return isDropped(change) ? overFor(run, change) : `Another run ships ${change.short_id} now`;
  if (change.landed_at || !fresh) return null;
  const repository = change.repository ?? repositoryOfRun(run);
  const branch = branchKey(reported, await defaultBranchesOf(ctx, { repository: repository ?? undefined, workspace: change.workspace }));
  if (!branch) return null;
  if (change.branch) return onBranch(change.branch, branch) ? null : `${change.short_id} is on ${change.branch}, and this run says ${branch}`;
  if (!repository) return null;
  try {
    await takeBranch(ctx, change, { repository, branch }, now);
    return null;
  } catch (error) {
    const said = (error as any)?.data?.message;
    if (!said) throw error;
    return said;
  }
}

/**
 * Move a run that is still starting, and its change, to `to`: the machine it is on must keep an old worktree that holds
 * the change's branch. Rule 4's one exception. Returns why not, or null. Not once a pull request is on the branch, whose
 * head cannot move, nor for any run but the change's current one, nor past its start, when a station may have used the branch.
 */
export async function moveRunBranch(ctx: Ctx, run: Run, to: string, now: number): Promise<string | null> {
  const change: CodeChange | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  if (!change?.branch || !change.repository) return "this run has no change with a branch to move";
  const over = overFor(run, change);
  if (over) return over;
  if (!onlyStarted(run) || !runLive(run)) return "the run is past its start";
  if (change.pr_number !== undefined || run.pr) return `${change.short_id} has a pull request on ${change.branch}`;
  const branch = branchKey(to, await defaultBranchesOf(ctx, { repository: change.repository, workspace: change.workspace }));
  if (!branch) return `${to} cannot be a change's branch`;
  if (branch !== change.branch) {
    try {
      await moveBranch(ctx, change, branch, now);
    } catch (error) {
      const said = (error as any)?.data?.message;
      if (!said) throw error;
      return said;
    }
  }
  await ctx.db.patch(run._id, { branch, updated_at: now, ...(run.placed_change ? { placed_change: { ...run.placed_change, branch } } : {}) });
  return null;
}

/** Whether this machine's cast knows changes, so it may be handed a run that has one (rule 3). */
export async function knowsChanges(ctx: Ctx, userId: Id<"users">, device: string | undefined): Promise<boolean> {
  const row: Doc<"devices"> | null = device ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", device)).first() : null;
  return !!row?.cli_version && !isBelowMinimum(row.cli_version, CHANGE_MIN_CLI);
}

/**
 * The graph a runner is handed, in names its CLI fills: a run started from the library or the web carries the graph as
 * written, whatever machine it lands on. Only for a run with no change, which is all an older machine is ever given.
 */
export async function graphForRunner<T>(ctx: Ctx, run: Run, graph: T): Promise<T> {
  if (run.change_id || !run.task_id) return graph;
  const device = await machineToRun(ctx, run);
  return !device || (await knowsChanges(ctx, run.user_id, device)) ? graph : graphForOlderRunner(graph);
}

/** What a feed says of a run's change beside its id. Nothing when the two are in different workspaces: the change's own rule then answers (CH14). */
export async function changeWordsOf(ctx: Ctx, run: Pick<Run, "change_id" | "workspace">): Promise<{ change_short_id?: string; change_title?: string }> {
  const change: CodeChange | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  return change && change.workspace === run.workspace ? { change_short_id: change.short_id, change_title: change.title } : {};
}
