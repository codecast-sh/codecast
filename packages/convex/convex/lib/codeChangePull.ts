// A code change and its pull request (docs/architecture/changes.md CH6, rule 6): it belongs to the change on its head
// branch, and an open one nobody's change has makes the team's.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { isConversationOwner } from "../privacy";
import { computeWorkspaceKey, resolveWorkspaceKey, workspaceGrantsAccess } from "./accessKeys";
import { branchOfRun, defaultBranchesOf, pullBranch } from "./changeBranch";
import { holderOf, isCurrent, waitingOn } from "./changeGate";
import { changeMayFollow, changeOfPull, changeOpen, type CodeChange } from "./codeChangeRead";
import { isNotRecorded, isOn, makeChange } from "./codeChangeWrite";
import { normalizeRepository, prByNumber } from "./gitRefs";
import { shipsChange } from "./runGraph";

type Ctx = { db: any; scheduler?: any; runMutation?: any };
type Pull = Doc<"pull_requests">;

/** How many of a branch's newest runs are read for one that ships it with no change. */
const RUNS_READ = 20;

/** Whether a run without a change already ships this branch: its pull request stays a plain row, as before changes. */
async function shippedLoose(ctx: Ctx, repository: string, branch: string): Promise<boolean> {
  const runs: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs").withIndex("by_branch", (q: any) => q.eq("branch", branch)).order("desc").take(RUNS_READ);
  for (const run of runs) {
    if (run.change_id || branchOfRun(run) !== branch || (run.repository && normalizeRepository(run.repository) !== repository)) continue;
    if (await shipsChange(ctx, run)) return true;
  }
  return false;
}

/** Write an open pull request's number on its open change. The one it has gives way only once that pull request has ended. */
async function numbered(ctx: Ctx, change: CodeChange, repository: string, number: number, now: number): Promise<CodeChange> {
  if (!changeOpen(change) || change.pr_number === number) return change;
  if (change.pr_number !== undefined && (await prByNumber(ctx as any, repository, change.pr_number))?.state === "open") return change;
  const patch = { pr_number: number, started_at: change.started_at ?? now, updated_at: now };
  await ctx.db.patch(change._id, patch);
  return { ...change, ...patch };
}

/**
 * The pull request a run says it opened, on its change: at once, since GitHub may tell of it late or never. One GitHub
 * has told of is the change's only while it is open and on the change's branch.
 */
export async function pullOfRun(ctx: Ctx, run: Pick<Doc<"workflow_runs">, "_id" | "change_id">, pr: { repository: string; number: number }, now = Date.now()): Promise<void> {
  const change: CodeChange | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const repository = normalizeRepository(pr.repository);
  if (!change || !isCurrent(run, change) || change.repository !== repository) return;
  const row: Pull | null = await prByNumber(ctx as any, repository, pr.number);
  if (row && (row.state !== "open" || pullBranch(row, new Set()) !== change.branch)) return;
  await numbered(ctx, change, repository, pr.number, now);
}

/** A pull request opened, closed or merged: the tasks of its change are asked again whether they are done (CH8). */
export async function settleOnPull(ctx: Ctx, pull: Pick<Pull, "repository" | "number">): Promise<void> {
  const changes: CodeChange[] = await ctx.db.query("code_changes").withIndex("by_repository_pr", (q: any) => q.eq("repository", normalizeRepository(pull.repository)).eq("pr_number", pull.number)).collect();
  for (const change of changes) await ctx.scheduler?.runAfter(0, internal.codeChangesSweep.settle, { change_id: change._id });
}

/**
 * The change of a pull request, wherever GitHub describes one: the one that has its head branch, which keeps it once it
 * has ended, else a new one of the team's, owned by its author. Its number is written while both are open. None is made
 * when it has ended, when nobody on the team is its author, while minting is off, or when nobody said whose the head is.
 */
export async function changeForPull(ctx: Ctx, pull: Pull, author: Id<"users"> | null, said: { default_branch?: string } = {}, now = Date.now()): Promise<CodeChange | null> {
  const repository = normalizeRepository(pull.repository);
  const workspace = `team:${pull.team_id}`;
  const defaults = await defaultBranchesOf(ctx, { repository, workspace }, said.default_branch);
  const branch = pullBranch(pull, defaults);
  const known = await changeOfPull(ctx, repository, pull.number);
  if (known) return known;
  const holder = branch ? await holderOf(ctx, repository, branch) : null;
  const held = holder && !holder.landed_at ? holder : branch ? await waitingOn(ctx, repository, branch, workspace) : null;
  if (held) return pull.state === "open" && (await changeMayFollow(ctx, held, pull)) ? numbered(ctx, held, repository, pull.number, now) : held;
  // Asked before the reads that only a new change needs: every open pull request GitHub describes comes through here.
  if (!branch || pull.state !== "open" || !author || !(await isOn(ctx, "change_minting")) || !(await workspaceGrantsAccess(ctx, author, workspace)) || (await shippedLoose(ctx, repository, branch))) return null;
  const conv: Doc<"conversations"> | null = pull.shepherd_conversation_id ? await ctx.db.get(pull.shepherd_conversation_id) : null;
  const ships = conv && (await isConversationOwner(ctx, author, conv)) && computeWorkspaceKey({ user_id: author }, conv) === workspace ? conv : null;
  const task: Doc<"tasks"> | null = pull.task_ids?.length === 1 ? await ctx.db.get(pull.task_ids[0]!) : null;
  const linked = task && !task.carrier_of && (await resolveWorkspaceKey(ctx, task)) === workspace ? task : null;
  try {
    return await makeChange(ctx, author, { source: "pr", pr_number: pull.number }, { conv: ships, asked: null, task: linked, workspace, repository, defaults }, pull, now);
  } catch (error) {
    if (isNotRecorded(error)) return null;
    throw error;
  }
}
