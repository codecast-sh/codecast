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
import { linkedGitDir, ownGitDir } from "./gitDirPlace.js";
import { listedPaths, missingHeld, namedPathOf, notedTree, noteHeldTrees, reposOf, standingHeld } from "./heldRecord.js";
import { betweenDeletes, CHECKING_PREFIX, formerPathOf, markKept, sayKept, SWEEPING_PREFIX, TRASH_GRACE_MS, TRASH_PREFIX, WORKTREES_DIR } from "./trash.js";
import { realSpelling } from "./treePolicy.js";
import { noteHoldsListed } from "./ownReservation.js";

/** Whether `trash` is the tree that stood at `former`: known, by what it says itself or its folder, or only by git's name for it. */
function isTrashOf(trash: string, former: string): "known" | "named" | null {
  const said = formerPathOf(trash);
  const at = said ? realSpelling(said) : notedTree(trash)?.path;
  if (at) return at === former ? "known" : null;
  return namedPathOf(trash) === former ? "named" : null;
}

const trashIn = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((n) => n.startsWith(TRASH_PREFIX)).map((n) => path.join(dir, n));
  } catch {
    return []; // the folder is gone
  }
};

/** Each listed tree that is gone and has trash to go back from, the latest. Reads only: one stat a listed path, and one or two folders for each that is gone. */
export function heldInTrash(): { former: string; trash: string }[] {
  const listed = listedPaths();
  return missingHeld(listed).flatMap((former) => {
    try {
      const dirs = new Set([path.dirname(former), ...reposOf(former).map((r) => realSpelling(path.join(r, WORKTREES_DIR)))]);
      const its = [...dirs].flatMap(trashIn).filter((t) => !listed.has(t)).flatMap((t) => {
        const how = isTrashOf(t, former);
        return how ? [{ t, how, at: fs.statSync(t).mtimeMs }] : [];
      }).sort((a, b) => Number(b.how === "known") - Number(a.how === "known") || b.at - a.at);
      return its.length ? [{ former, trash: its[0].t }] : [];
    } catch {
      return []; // its trash went meanwhile, or cannot be read: looked at again next time
    }
  });
}

/** Mark the trash beside the listed paths that may be one of them, and name each marked piece in the log. */
function markBesideListed(log: (line: string) => void): void {
  for (const dir of new Set([...listedPaths()].map((p) => path.dirname(p)))) for (const t of trashIn(dir)) sayKept(markKept(t), log);
}

/**
 * The listed trees that stand and that git does not answer for: their git directory is gone, or belongs to another tree
 * that stands. A put-back leaves this when the disk is full or the daemon stops halfway, so each pass reads it from the
 * disk. One whose git directory names a place where nothing stands was moved by hand, and git still works in it.
 */
function withoutGitDir(): string[] {
  return standingHeld().flatMap(({ at, gitDir }) => {
    if (!gitDir || ownGitDir(at)) return [];
    let names: string | null = null;
    try { names = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "gitdir"), "utf-8").trim()); } catch { /* gone */ }
    return !names || fs.existsSync(names) ? [at] : [];
  });
}

export const HELD_TRASH_INTERVAL_MS = 60_000;

/**
 * One guarded pass for a timer. It never throws, a tick that comes while one runs is skipped, and what fails is tried
 * again at every tick but said once, until it fails another way or works.
 */
export function heldTrashTick(log: (line: string) => void, deps: { refreshReservation?: () => Promise<void> } = {}): () => Promise<void> {
  let running = false;
  const said = new Map<string, string>();
  const once = (tree: string, what: string) => {
    if (said.get(tree) !== what) log(`[WORKTREE-HELD] ${tree} ${what}`);
    said.set(tree, what);
  };
  const failed = (tree: string, what: string, err: unknown) => once(tree, `${what}: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
  const list = async (tree: string) => {
    try {
      once(tree, await relink(tree));
    } catch (err) {
      failed(tree, "stands, and git does not list it yet", err);
    }
  };
  const note = () => {
    try {
      noteHeldTrees();
      said.delete("the note of what stands");
    } catch (err) {
      failed("the note of what stands", "could not be written", err);
    }
  };
  return async () => {
    if (running) return;
    running = true;
    note(); // what is gone now is noted as gone, and the trash that may be it marked, before anything stands there again
    // Every hold is recorded beside the rest, sessions or none, for the first prune after it (goneNames.ts). Never throws,
    // and neither its question to the server nor a put-back that hangs holds up the other.
    const holds = noteHoldsListed({ log, refreshReservation: deps.refreshReservation });
    try {
      markBesideListed(log);
      for (const tree of withoutGitDir()) await list(tree);
      for (const { former, trash } of heldInTrash()) {
        try {
          await asOperation(former, () => putBack(trash, former));
          log(`[WORKTREE-HELD] put ${former} back from the trash: it is on this host's never-touch list${path.basename(trash).startsWith(SWEEPING_PREFIX) ? "; a delete had claimed it, so files may be missing" : ""}`);
          await list(former);
        } catch (err) {
          failed(former, "is on this host's never-touch list and could not go back from the trash", err);
        }
      }
    } catch (err) {
      failed("a pass", "failed", err);
    }
    note();
    await holds;
    running = false;
  };
}

/** Start the daemon's clock for it. */
export function startHeldTrashRestorer(log: (line: string) => void, everyMs = HELD_TRASH_INTERVAL_MS, deps: { refreshReservation?: () => Promise<void> } = {}): ReturnType<typeof setInterval> {
  const tick = heldTrashTick(log, deps);
  void tick(); // what stands is noted from the start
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

/**
 * Move `trash` back to `former`, which is free. The files are safe from then on, whatever git makes of them (relink).
 * Trash that is claimed or due may have been picked for a delete before the tree was listed, so it moves only while no
 * delete runs; younger trash never was, and waits for nobody.
 */
async function putBack(trash: string, former: string): Promise<void> {
  const { readDestroyMark, restoreTrash } = await import("./destroyGuard.js");
  const name = path.basename(trash);
  const move = () => {
    const mark = readDestroyMark(trash);
    if (mark) restoreTrash(trash, mark);
    else fs.renameSync(trash, former);
  };
  const young = !name.startsWith(SWEEPING_PREFIX) && !name.startsWith(CHECKING_PREFIX) && Date.now() - fs.statSync(trash).mtimeMs < TRASH_GRACE_MS;
  if (young) move();
  else betweenDeletes(path.dirname(trash), move);
}

/**
 * Give a tree whose git directory was pruned, or is another tree's by now, a new one, and say what git makes of it. Its HEAD went with the old one, so
 * it is the one noted while the tree stood, else `codecast/<name>`, the branch a run's tree is made on. What the tree
 * held uncommitted was committed there before it was trashed. A branch another worktree has checked out is taken
 * detached. What differs from it is counted, never changed. The new directory is made whole before it takes its name,
 * so a failure (a full disk) leaves nothing and can be tried again.
 */
async function relink(tree: string): Promise<string> {
  const admin = linkedGitDir(tree);
  if (!admin) return "it is no git worktree";
  if (ownGitDir(tree)) return "git lists it";
  const worktrees = path.dirname(admin);
  const common = path.dirname(worktrees);
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  const git = async (...args: string[]) => String((await execFileAsync("git", args, { encoding: "utf-8", env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })).stdout).trim();
  const head = notedTree(tree)?.head ?? `ref: refs/heads/codecast/${path.basename(tree)}`;
  const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
  const tip = await git("--git-dir", common, "rev-parse", "--verify", "--quiet", `${branch ? `refs/heads/${branch}` : head}^{commit}`).catch(() => "");
  if (!tip) return `git does not list it: there is no ${branch ? `branch ${branch}` : `commit ${head}`}`;
  const { branchTaken, placeGitDir } = await import("./gitDirPlace.js");
  const taken = !!branch && branchTaken(common, branch);
  fs.mkdirSync(worktrees, { recursive: true }); // git removes it with the last worktree
  const staged = fs.mkdtempSync(path.join(worktrees, "held-"));
  try {
    fs.writeFileSync(path.join(staged, "HEAD"), branch && !taken ? `ref: refs/heads/${branch}\n` : `${tip}\n`);
    fs.writeFileSync(path.join(staged, "commondir"), "../..\n");
    fs.writeFileSync(path.join(staged, "gitdir"), `${path.join(tree, ".git")}\n`);
    await git("--git-dir", staged, "--work-tree", tree, "read-tree", "HEAD");
    placeGitDir({ from: staged, common, id: path.basename(tree), tree, standsAt: tree });
  } catch (err) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw err;
  }
  const differs = await git("-C", tree, "status", "--porcelain").then((s) => s.split("\n").filter(Boolean).length, () => 0);
  return `git lists it again on ${branch ?? tip.slice(0, 10)}${taken ? ", detached since another worktree has it" : ""}${differs ? `, with ${differs} path(s) that differ from it` : ""}`;
}
