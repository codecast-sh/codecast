// Where a checkout keeps its runs' files (line-profile.md LP4).
import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { spawnSync } from "../proc.js";

/**
 * The directory holding a checkout's run files: one directory per run slug
 * (runner.ts runSlug), inside the repository's own git directory so nothing
 * there is ever committed. A run's isolated hands work in a worktree of the
 * same name, so a directory here is also how a worktree is known to be a
 * run's. Outside a repository it lives in codecast's own directory: a run executes what it finds here.
 */
export function lineRunsRoot(cwd: string): string {
  // A main checkout's own root needs no git call (the daemon asks from its loop, worktreeGc.ts). A `.git` with no HEAD
  // is not a repository's: Claude Code writes `<cwd>/.git/info/exclude` wherever a session starts, so one started in a
  // subfolder (Union's outreach/) leaves a bare `.git` there, and runs that took it for the checkout's kept half their
  // records apart from the rest (Green read an empty proof dir and Build ran out of visits, ct-61693, 2026-10-26).
  try { if (fs.existsSync(path.join(cwd, ".git", "HEAD"))) return path.join(cwd, ".git", "cast-line"); } catch {}
  try {
    const r = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    if (r.status === 0 && r.stdout.trim()) return path.join(r.stdout.trim(), "cast-line");
  } catch {}
  return codecastPath("cast-line");
}

/** The newest checkpoint file of `runId` under the checkout's run dirs (runResume.ts checkpointPath), or null. */
export function findCheckpointFile(cwd: string, runId: string): string | null {
  const root = lineRunsRoot(cwd);
  const name = `${runId.replace(/[^\w-]/g, "")}.json`;
  let dirs: string[];
  try { dirs = fs.readdirSync(root); } catch { return null; }
  let best: { file: string; at: number } | null = null;
  for (const d of dirs) {
    const file = path.join(root, d, "runs", name);
    try {
      const at = fs.statSync(file).mtimeMs;
      if (!best || at > best.at) best = { file, at };
    } catch { /* not here */ }
  }
  return best?.file ?? null;
}

/** The names under a checkout's run dirs, each the name of the worktree its run's hands work in. */
export function runTreeNames(root: string): Set<string> {
  try { return new Set(fs.readdirSync(lineRunsRoot(root))); } catch { return new Set(); }
}

/** The checkpoints under a checkout's run dirs, of the runs `runIds` or else every run: each with the run dir it sits
 *  in and the context it saved (empty while half written). */
export function* runCheckpointsOf(cwd: string, runIds?: Iterable<string>, strict = false): Generator<{ dir: string; runId: string; context: Record<string, unknown> }> {
  const root = lineRunsRoot(cwd);
  const wanted = runIds ? [...runIds].map((id) => `${id.replace(/[^\w-]/g, "")}.json`) : null;
  let dirs: string[];
  try { dirs = fs.readdirSync(root); } catch (err) { if (strict && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err; return; }
  for (const dir of dirs) {
    let names = wanted;
    if (!names) {
      try {
        names = fs.readdirSync(path.join(root, dir, "runs")).filter((n) => n.endsWith(".json"));
      } catch (err) {
        // The run root also holds scripts alongside the directories.
        if (strict && !["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
        continue;
      }
    }
    for (const name of names) {
      const file = path.join(root, dir, "runs", name);
      if (wanted && !fs.existsSync(file)) continue;
      let context: Record<string, unknown> = {};
      const runId = name.slice(0, -5);
      try {
        const checkpoint = JSON.parse(fs.readFileSync(file, "utf-8"));
        if (strict && (checkpoint?.run_id !== runId || !checkpoint.context)) throw new Error("incomplete run checkpoint");
        context = checkpoint?.context ?? {};
      } catch (err) { if (strict) throw err; /* half written: the dir names it */ }
      yield { dir, runId, context };
    }
  }
}

/**
 * The worktrees of `repo` one run works in: its run tree (its checkpoint's `context.worktree`, else the run dir's
 * name), and the worktree it started from (`context.project_path`), where its runner works. Removing either under a
 * live run fails every read it makes after: ct-114604's session destroyed the checkout its run started from while Go
 * live waited there hours after Land, and the wait missed its deploy going live.
 */
export function treesOfRun(repo: string, dir: string, context: Record<string, unknown>): string[] {
  const trees = [typeof context.worktree === "string" && context.worktree ? context.worktree : dir, dir];
  if (typeof context.project_path === "string") {
    const rel = path.relative(path.join(repo, ".codecast", "worktrees"), context.project_path);
    const name = rel.split(path.sep)[0];
    if (name && !rel.startsWith("..") && !path.isAbsolute(rel)) trees.push(name);
  }
  return trees;
}

/** The worktrees of a checkout that the runs `runIds` work in (treesOfRun). */
export function runTreesOf(cwd: string, runIds: Iterable<string>): Set<string> {
  const trees = new Set<string>();
  for (const { dir, context } of runCheckpointsOf(cwd, runIds)) for (const t of treesOfRun(cwd, dir, context)) trees.add(t);
  return trees;
}

/** The runs with a checkpoint here that work in worktree `name` (treesOfRun), live or not, with the task each is on. `strict`: throws where one cannot be read. */
export function runsWorkingIn(cwd: string, name: string, strict = false): Array<{ runId: string; taskId: string | null }> {
  return [...runCheckpointsOf(cwd, undefined, strict)]
    .filter(({ dir, context }) => treesOfRun(cwd, dir, context).includes(name))
    .map(({ runId, context }) => ({ runId, taskId: typeof context.task_id === "string" ? context.task_id : null }));
}
