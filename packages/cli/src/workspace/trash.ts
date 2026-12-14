/**
 * Deferred deletion for destroyed worktrees.
 *
 * Unlinking a worktree takes seconds — node_modules alone is hundreds of
 * thousands of files — and `cast ws destroy` used to wait for all of it. A
 * rename is one directory entry, so destroy hands the tree to a `_trash-<uuid>`
 * sibling and returns; the bytes go later. The delay is the second reason:
 * a destroy of the wrong workspace is recoverable until the next workspace
 * operation sweeps the trash past its grace period (ct-49542).
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync, spawn } from "../proc.js";

export const TRASH_PREFIX = "_trash-";

/** How long a destroyed worktree stays on disk before a sweep may delete it. */
export const TRASH_GRACE_MS = 5 * 60_000;

/** Trash a detached sweep has claimed. Its rm runs on, so another sweep
 *  leaves it alone for SWEEP_RETRY_MS and takes it again only if that rm died. */
export const SWEEPING_PREFIX = `${TRASH_PREFIX}sweeping-`;
export const SWEEP_RETRY_MS = 60 * 60_000;

/** Rename `target` to a trash sibling and return the new path. */
export function moveToTrash(target: string): string {
  const trashPath = path.join(path.dirname(target), `${TRASH_PREFIX}${randomUUID()}`);
  fs.renameSync(target, trashPath);
  // Why: a rename leaves the directory's own mtime untouched, and the sweep
  // ages trash by mtime — without this an idle worktree is swept at once.
  const now = new Date();
  try {
    fs.utimesSync(trashPath, now, now);
  } catch {
    /* an unstampable trash dir is swept early, never late */
  }
  return trashPath;
}

function trashIn(dir: string, now = Date.now()): { due: string[]; young: string[] } {
  const found = { due: [] as string[], young: [] as string[] };
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.startsWith(TRASH_PREFIX)) continue;
    const full = path.join(dir, entry);
    try {
      const grace = entry.startsWith(SWEEPING_PREFIX) ? SWEEP_RETRY_MS : TRASH_GRACE_MS;
      (now - fs.statSync(full).mtimeMs < grace ? found.young : found.due).push(full);
    } catch {
      /* gone meanwhile */
    }
  }
  return found;
}

/** Start `file` detached; call `onMissing` when the binary is not there. */
type SpawnDetached = (file: string, args: string[], onMissing: () => void) => void;

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

function spawnDetached(file: string, args: string[], onMissing: () => void): void {
  const child = spawn(file, args, { detached: true, stdio: "ignore" });
  // A missing binary fails after spawn returns, as an error event.
  child.on("error", (err) => {
    if (isMissing(err)) onMissing();
    /* any other failure: the claim is taken again after SWEEP_RETRY_MS */
  });
  child.unref();
}

/**
 * Claim the due trash in `dir` and delete it in a detached low-priority rm, so
 * the caller never waits on it. Deleting one worktree's node_modules took over
 * 13 minutes on a loaded Mac, and acquire used to await it before making the
 * worktree a change flow was waiting on.
 */
export function sweepTrashDetached(dir: string, run: SpawnDetached = spawnDetached): string[] {
  const claimed: string[] = [];
  const now = new Date();
  for (const full of trashIn(dir).due) {
    const claim = path.join(dir, `${SWEEPING_PREFIX}${randomUUID()}`);
    try {
      fs.renameSync(full, claim);
    } catch {
      continue; // gone meanwhile, or another sweep claimed it first
    }
    try {
      fs.utimesSync(claim, now, now);
    } catch {
      /* an unstamped claim is retried early, never late */
    }
    claimed.push(claim);
  }
  if (!claimed.length) return claimed;
  // Without the priority tool (Windows, a Linux with no util-linux), delete in
  // this process instead, as sweepTrashAtLowPriority does: never let trash pile up.
  const removePlain = () => {
    for (const claim of claimed) void fs.promises.rm(claim, { recursive: true, force: true }).catch(() => {});
  };
  const [cmd, args] = lowPriorityRemove(claimed);
  try {
    run(cmd, args, removePlain);
  } catch (err) {
    if (isMissing(err)) removePlain();
  }
  return claimed;
}

type Run = (file: string, args: string[], opts: { timeout: number }) => Promise<unknown>;

export function lowPriorityRemove(dirs: readonly string[], platform = process.platform): [string, string[]] {
  return platform === "darwin"
    ? ["taskpolicy", ["-b", "rm", "-rf", "--", ...dirs]]
    : ["ionice", ["-c", "2", "-n", "7", "nice", "-n", "19", "rm", "-rf", "--", ...dirs]];
}

export async function sweepTrashAtLowPriority(dir: string, run: Run = (file, args, opts) => execFileAsync(file, args, opts)): Promise<{ swept: string[]; young: string[] }> {
  const { due, young } = trashIn(dir);
  if (!due.length) return { swept: [], young };
  const [cmd, args] = lowPriorityRemove(due);
  try {
    await run(cmd, args, { timeout: 60 * 60_000 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      for (const full of due) await fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { swept: due.filter((full) => !fs.existsSync(full)), young };
}
