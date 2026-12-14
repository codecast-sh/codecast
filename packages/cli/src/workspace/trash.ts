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
      (now - fs.statSync(full).mtimeMs < TRASH_GRACE_MS ? found.young : found.due).push(full);
    } catch {
      /* gone meanwhile */
    }
  }
  return found;
}

type Run = (file: string, args: string[], opts: { timeout: number }) => Promise<unknown>;
type Spawn = (file: string, args: string[], opts: { detached: true; stdio: "ignore" }) => { on(event: "error", cb: () => void): unknown; unref(): void };

/**
 * The command that deletes `dirs` at background IO priority, so a node_modules
 * delete cannot starve the daemon's own writes: `ionice -c3` (idle class; `-t`
 * runs rm even where the class cannot be set) on Linux, `taskpolicy -b` on
 * macOS. Linux honours the class only under an IO scheduler that reads it (bfq,
 * mq-deadline); `none`, common on NVMe, ignores it.
 */
export function lowPriorityRemove(dirs: readonly string[], platform = process.platform): [string, string[]] {
  return platform === "darwin"
    ? ["taskpolicy", ["-b", "rm", "-rf", "--", ...dirs]]
    : ["ionice", ["-c3", "-t", "rm", "-rf", "--", ...dirs]];
}

const runFile: Run = (file, args, opts) => execFileAsync(file, args, opts);

/** Delete `dirs` whole at background IO priority (lowPriorityRemove), or in this process when the priority tool is missing. */
export async function removeAtLowPriority(dirs: readonly string[], run: Run = runFile, platform = process.platform): Promise<void> {
  if (!dirs.length) return;
  const [cmd, args] = lowPriorityRemove(dirs, platform);
  try {
    await run(cmd, args, { timeout: 60 * 60_000 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return; // a partial delete is retried by the next sweep
    for (const full of dirs) await fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
  }
}

/** Delete trash siblings in `dir` older than the grace period, at background IO priority. */
export async function sweepTrashAtLowPriority(dir: string, run: Run = runFile, platform = process.platform): Promise<{ swept: string[]; young: string[] }> {
  const { due, young } = trashIn(dir);
  await removeAtLowPriority(due, run, platform);
  return { swept: due.filter((full) => !fs.existsSync(full)), young };
}

/** Delete trash siblings in `dir` that are older than the grace period. */
export async function sweepTrash(dir: string, run: Run = runFile, platform = process.platform): Promise<string[]> {
  return (await sweepTrashAtLowPriority(dir, run, platform)).swept;
}

/**
 * Delete a trashed tree off this process's loop, detached and at background IO
 * priority; plain `rm -rf` when the priority tool is missing. The workspace
 * trash sweep catches what this misses.
 */
export function deleteInBackground(dir: string, start: Spawn = spawn as unknown as Spawn, platform = process.platform): void {
  const launch = (cmd: string, args: string[], fallback?: () => void) => {
    try {
      const child = start(cmd, args, { detached: true, stdio: "ignore" });
      child.on("error", () => fallback?.());
      child.unref();
    } catch {
      fallback?.();
    }
  };
  const [cmd, args] = lowPriorityRemove([dir], platform);
  launch(cmd, args, () => launch("rm", ["-rf", "--", dir]));
}
