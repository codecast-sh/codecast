/**
 * A tree on the host's never-touch list (treePolicy.ts) that is in the trash goes back where it stood.
 *
 * Every removal asks the list first, but only in a process that knows it: a run's process keeps the codecast it started
 * on for as long as the run waits, days at times, and one from before the list trashes a listed tree when it ends. The
 * list can also name a tree just after it went. The sweeps never delete such trash (trash.ts trashHeld); an old
 * process's own sweep still would, once the trash is TRASH_GRACE_MS old, so the daemon asks here every minute.
 *
 * Only a tree the list names itself, or one a listed path stands in, goes back. Under a listed folder or host every
 * trash is left as it lies: nothing says which of it was meant to go. So is trash the list names by its own path.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "../proc.js";
import { CHECKING_PREFIX, formerPathOf, linkedGitDir, SWEEPING_PREFIX, TRASH_PREFIX, WORKTREES_DIR } from "./trash.js";
import { readTreePolicy } from "./treePolicy.js";

/** The topmost folder missing on the way to `p`, or null when `p` stands. */
function missingFrom(p: string): string | null {
  if (fs.existsSync(p)) return null;
  let at = p;
  while (!fs.existsSync(path.dirname(at))) at = path.dirname(at);
  return at;
}

/** The latest trash of the tree that stood at `former`. A sweep's claim is left out: its delete may have begun. */
function trashOf(former: string, listed: ReadonlySet<string>): string | null {
  const dir = path.dirname(former);
  const found = fs.readdirSync(dir)
    .filter((n) => n.startsWith(TRASH_PREFIX) && !n.startsWith(SWEEPING_PREFIX) && !n.startsWith(CHECKING_PREFIX))
    .map((n) => path.join(dir, n))
    .filter((t) => !listed.has(t) && formerPathOf(t) === former)
    .map((t) => ({ t, at: fs.statSync(t).mtimeMs }));
  return found.sort((a, b) => b.at - a.at)[0]?.t ?? null;
}

/** Each listed tree that is gone and has trash to go back from. Reads only: one stat a listed path, and one folder for each that is gone. */
export function heldInTrash(): { former: string; trash: string }[] {
  const policy = readTreePolicy();
  if ("unreadable" in policy) return [];
  const listed = new Set(policy.hold.paths.map((h) => h.path));
  return [...new Set([...listed].map(missingFrom))].flatMap((former) => {
    try {
      const trash = former && trashOf(former, listed);
      return trash ? [{ former, trash }] : [];
    } catch {
      return []; // its trash went meanwhile, or cannot be read: looked at again next time
    }
  });
}

export const HELD_TRASH_INTERVAL_MS = 60_000;

/**
 * One guarded pass for a timer. It never throws, a tick that comes while one runs is skipped, and what fails is tried
 * again at every tick but said once, until it fails another way or works.
 */
export function heldTrashTick(log: (line: string) => void): () => Promise<void> {
  let running = false;
  const said = new Map<string, string>();
  /** Trees that stand again and git does not list yet (a full disk, say). */
  const unlisted = new Set<string>();
  const failed = (tree: string, what: string, err: unknown) => {
    const line = `[WORKTREE-HELD] ${tree} ${what}: ${String((err as Error)?.message ?? err).split("\n")[0]}`;
    if (said.get(tree) !== line) log(line);
    said.set(tree, line);
  };
  const list = async (tree: string) => {
    try {
      const how = await relink(tree);
      unlisted.delete(tree);
      said.delete(tree);
      log(`[WORKTREE-HELD] ${tree}: ${how}`);
    } catch (err) {
      failed(tree, "is back, and git does not list it yet", err);
    }
  };
  return async () => {
    if (running) return;
    running = true;
    try {
      for (const tree of unlisted) {
        if (fs.existsSync(tree)) await list(tree);
        else unlisted.delete(tree);
      }
      for (const { former, trash } of heldInTrash()) {
        try {
          await asOperation(former, () => putBack(trash, former));
          log(`[WORKTREE-HELD] put ${former} back from the trash: it is on this host's never-touch list`);
          unlisted.add(former);
          await list(former);
        } catch (err) {
          failed(former, "is on this host's never-touch list and could not go back from the trash", err);
        }
      }
    } catch (err) {
      failed("a pass", "failed", err);
    } finally {
      running = false;
    }
  };
}

/** Start the daemon's clock for it. */
export function startHeldTrashRestorer(log: (line: string) => void, everyMs = HELD_TRASH_INTERVAL_MS): ReturnType<typeof setInterval> {
  const tick = heldTrashTick(log);
  const timer = setInterval(() => { void tick(); }, everyMs);
  timer.unref?.();
  return timer;
}

/** Run `fn` as the workspace's one operation, so a release still under way is over first; it throws while one is. */
async function asOperation<T>(tree: string, fn: () => Promise<T>): Promise<T> {
  const root = path.dirname(tree);
  if (!root.endsWith(`/${WORKTREES_DIR}`)) return fn();
  const { withWorkspaceOperation } = await import("./portReservations.js");
  return withWorkspaceOperation(root.slice(0, -WORKTREES_DIR.length - 1), path.basename(tree), fn);
}

/** Move `trash` back to `former`, which is free. The files are safe from then on, whatever git makes of them (relink). */
async function putBack(trash: string, former: string): Promise<void> {
  const { readDestroyMark, restoreTrash } = await import("./destroyGuard.js");
  const mark = readDestroyMark(trash);
  if (mark) restoreTrash(trash, mark);
  else fs.renameSync(trash, former);
}

/**
 * Give a tree whose git directory was pruned a new one, and say what git makes of it. Its HEAD went with the old one: a
 * run's tree is made on `codecast/<name>`, and what it held uncommitted was committed there before it was trashed, so
 * that branch is taken, detached when another worktree has it. What differs from it is counted, never changed. The new
 * directory is made whole before it takes its name, so a failure (a full disk) leaves nothing and can be tried again.
 */
async function relink(tree: string): Promise<string> {
  const admin = linkedGitDir(tree);
  if (!admin) return "it is no git worktree";
  if (fs.existsSync(admin)) return "git lists it";
  const worktrees = path.dirname(admin);
  const common = path.dirname(worktrees);
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  const git = async (...args: string[]) => String((await execFileAsync("git", args, { encoding: "utf-8", env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })).stdout).trim();
  const branch = `codecast/${path.basename(tree)}`;
  const tip = await git("--git-dir", common, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`).catch(() => "");
  if (!tip) return `git does not list it: there is no branch ${branch}`;
  const { branchTaken, placeGitDir } = await import("./gitDirPlace.js");
  const taken = branchTaken(common, branch);
  fs.mkdirSync(worktrees, { recursive: true }); // git removes it with the last worktree
  const staged = fs.mkdtempSync(path.join(worktrees, "held-"));
  try {
    fs.writeFileSync(path.join(staged, "HEAD"), taken ? `${tip}\n` : `ref: refs/heads/${branch}\n`);
    fs.writeFileSync(path.join(staged, "commondir"), "../..\n");
    fs.writeFileSync(path.join(staged, "gitdir"), `${path.join(tree, ".git")}\n`);
    await git("--git-dir", staged, "--work-tree", tree, "read-tree", "HEAD");
    placeGitDir({ from: staged, common, id: path.basename(admin), tree, standsAt: tree });
  } catch (err) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw err;
  }
  const differs = await git("-C", tree, "status", "--porcelain").then((s) => s.split("\n").filter(Boolean).length, () => 0);
  return `git lists it again on ${branch}${taken ? ", detached since another worktree has it" : ""}${differs ? `, with ${differs} path(s) that differ from it` : ""}`;
}
