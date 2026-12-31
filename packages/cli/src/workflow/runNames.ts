// The one name a run goes by on disk (docs/architecture/changes.md CH11): its worktree, its `codecast/` branch and its
// run directory share it, so a second visit, a retry or a resume finds the same three. A run of a change is named for
// the change and a run of a task for the task. A name already in use stays: the branch a change is stored on, and the
// directory that holds a run's checkpoint, are read before a new name is made up, so a run started as
// `change-ct-9` keeps it after its change was given an id.
import * as fs from "node:fs";
import * as path from "node:path";
import { readFrozenChange, readPlacedChange, type FrozenChange } from "./flowChangeFile.js";
import { lineRunsRoot } from "./runDirs.js";
import type { WorkflowGraph } from "./types";

export const slugPart = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * The name of a run of `graph`: the one its context says it goes by (`run_slug`, runDirName), else the flow and its
 * change, else the flow and its task. A run with neither is named for the moment.
 */
export function runSlug(graph: Pick<WorkflowGraph, "name">, context: Record<string, string>, fallback: string): string {
  return context["run_slug"] || `${slugPart(graph.name)}-${slugPart(context["change_id"] || context["task_id"] || `${fallback}-${Date.now().toString(36)}`)}`;
}

/** The run name in a branch a run made (`codecast/change-chg-7`, `codecast/change-ct-9`), or null for any other branch. */
export const runNameOfBranch = (branch: string | null | undefined): string | null => /^codecast\/([a-z0-9][a-z0-9-]*-(?:ct|chg)-\d+)$/.exec(branch ?? "")?.[1] ?? null;

/**
 * `$run_dir` (line-profile.md LP4): the run's files (proof, reps, the card),
 * inside the repository's own git directory so nothing there is ever
 * committed, and known from the first node, so every station and every
 * project command names the same place. Outside a repository it lives under
 * the temp directory.
 */
export function lineRunDir(cwd: string, slug: string): string {
  return path.join(lineRunsRoot(cwd), slug);
}

/** The runs here that froze change `changeId`, newest first: the directories whose change.json is that change's. */
export function frozenRunsOf(cwd: string, changeId: string): string[] {
  return frozenRuns(cwd).filter((r) => r.change.change === changeId).map((r) => r.name);
}

/** Every freeze of change `changeId` started from this checkout, newest first: for a run here, or one placed on another machine. */
export function startsOf(cwd: string, changeId: string): FrozenChange[] {
  const root = lineRunsRoot(cwd);
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { return []; }
  return dirs.flatMap((name) => [readFrozenChange(path.join(root, name)), readPlacedChange(path.join(root, name))])
    .filter((c): c is FrozenChange => c?.change === changeId).sort((a, b) => (b.frozen_at ?? 0) - (a.frozen_at ?? 0));
}

/** Every run here with a frozen change, newest first. */
export function frozenRuns(cwd: string): Array<{ name: string; change: FrozenChange }> {
  const root = lineRunsRoot(cwd);
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(root); } catch { return []; }
  return dirs.flatMap((name) => {
    const change = readFrozenChange(path.join(root, name));
    return change?.worktree === name ? [{ name, change }] : [];
  }).sort((a, b) => (b.change.frozen_at ?? 0) - (a.change.frozen_at ?? 0));
}

/** `name`, then the names a run takes when an earlier one's worktree of that name must stay (placedChange.ts runNameHere). */
export const nthRunName = (name: string, n: number): string => (n < 2 ? name : `${name}-${n}`);

/** The numbered name (nthRunName) run `runId` took here in place of `name`: the directory that holds its checkpoint or its change. */
function numberedRun(cwd: string, name: string, runId: string): string | undefined {
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(lineRunsRoot(cwd)); } catch { return undefined; }
  return dirs.filter((d) => d.startsWith(`${name}-`) && /^\d+$/.test(d.slice(name.length + 1)))
    .find((d) => fs.existsSync(path.join(lineRunDir(cwd, d), checkpointOf(runId))) || readFrozenChange(lineRunDir(cwd, d))?.run === runId);
}
const checkpointOf = (runId: string) => path.join("runs", `${runId.replace(/[^\w-]/g, "")}.json`);

export type NamedRun = { runId?: string; changeId?: string; taskId?: string; branch?: string; worktree?: string };

/**
 * The run directory's name for a runner that starts or resumes here, or null for a run with no change and no task. The
 * directory that holds this run's checkpoint wins, then the one the change was frozen into (or fetched into for this
 * run), so a started run is never renamed; else the name a new run takes.
 */
export function runDirName(cwd: string, graph: Pick<WorkflowGraph, "name">, run: NamedRun): string | null {
  const byTask = run.taskId ? runSlug(graph, { task_id: run.taskId }, "run") : null;
  // A run the server would not link to its change still works where the change was frozen, which its branch says.
  const frozen = [...(run.worktree ? [run.worktree] : []), ...(run.changeId ? frozenRunsOf(cwd, run.changeId)
    : run.branch ? frozenRuns(cwd).filter((r) => r.change.branch === run.branch && (r.name === byTask || !!r.change.change)).map((r) => r.name) : [])];
  const names = [...frozen, ...(run.changeId ? [runNameOfBranch(run.branch), runSlug(graph, { change_id: run.changeId }, "run")] : []), byTask].filter((n): n is string => !!n);
  const has = (file: string) => names.find((n) => fs.existsSync(path.join(lineRunDir(cwd, n), file)));
  const held = run.runId ? has(checkpointOf(run.runId)) ?? (run.worktree ? numberedRun(cwd, run.worktree, run.runId) : undefined) : undefined;
  return held ?? frozen[0] ?? names[0] ?? null;
}

/**
 * The name an earlier run here left for a named branch's change, or the shared checkout's: the newest change.json that
 * names a change on it. Read before the server is asked, so the start's checks look at the worktree the run will take
 * over. A session's edits are not guessed at: the server says which of its changes they go on.
 */
export function earlierRunName(top: string, of: { branch?: string; checkout?: boolean }): string | null {
  return frozenRuns(top).find(({ change }) => !!change.change && (of.branch ? change.branch === of.branch : !!of.checkout && change.source === "checkout"))?.name ?? null;
}
