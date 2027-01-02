import { acquireFileLock } from "../lockFile.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "../proc.js";
import { execFileToFile } from "../worktreeLegacy.js";
import { cloneUnchanged, heldFiles } from "./clonedCheckout.js";
import { placelessEnv } from "../gitRead.js";

/**
 * Runs one `git worktree add` while no other process adds a worktree to the
 * same repository, whose shared git directory is `common`.
 *
 * git writes a new worktree's admin files under .git/worktrees/<name> one at
 * a time, and every add reads all of them while it checks that the branch is
 * not checked out elsewhere. So two adds at once can read the other's
 * commondir before it holds anything and die ("failed to read
 * .git/worktrees/line-1/commondir: Success"). Line runs start several at a
 * time on one host. One add on Union's repository takes about 3 s, so ten
 * queued adds wait about half a minute.
 */
async function withWorktreeAdd<T>(common: string, add: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(path.join(common, "codecast-worktree-add.lock"), { waitMs: 10 * 60_000, staleMs: 30 * 60_000, describe: "git worktree add" });
  try {
    return await add();
  } finally {
    release();
  }
}

/**
 * `git worktree add <args>`, which make a worktree of `repoRoot` at `tree`: every one a session, run or review works in
 * is made here. `config` is git's own `-c` options. On macOS the files the checkout at `repoRoot` holds unchanged are
 * cloned rather than written again (clonedCheckout.ts); the worktree is the same either way, and a failure there leaves
 * git to write them. Elsewhere, and where there is little to clone, this is the plain command.
 *
 * The steps are the ones git takes inside that command. Until its files are out the worktree has no index of its own,
 * which is how one cut short is told from a whole one (worktreeLegacy.ts ownCheckout).
 */
export async function addWorktree(repoRoot: string, tree: string, args: string[], config: readonly string[] = []): Promise<void> {
  const env = placelessEnv();
  const read = (cwd: string, ...rest: string[]) => execFileSync("git", ["-C", cwd, ...config, "rev-parse", ...rest], { env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n");
  // The hook is the one this checkout names, as git takes it: a relative core.hooksPath read in the new worktree would
  // miss a hook git ignores, and run one that only the commit being checked out brings. Asked before the absolute form,
  // which git refuses for the /dev/null that turns hooks off.
  const [hookPath, common, mainIndex] = read(repoRoot, "--git-path", "hooks/post-checkout", "--path-format=absolute", "--git-common-dir", "--git-path", "index");
  const hook = path.resolve(repoRoot, hookPath!);
  const held = await heldFiles(repoRoot, mainIndex!).catch(() => []);
  await withWorktreeAdd(common!, () => execFileToFile("git", [...config, "worktree", "add", ...(held.length ? ["--no-checkout"] : []), ...args], { cwd: repoRoot, env }));
  if (!held.length) return;
  let head: string;
  try {
    const at = read(tree, "--absolute-git-dir", "HEAD");
    head = at[1]!;
    const index = path.join(at[0]!, "index.codecast");
    await cloneUnchanged(repoRoot, tree, held, index).catch(() => {});
    // What is left is mostly small files, where the time goes into making each one: four at a time takes half as long.
    await execFileToFile("git", ["-c", "checkout.workers=4", ...config, "reset", "--hard", "--quiet", "--no-recurse-submodules"], { cwd: tree, env: { ...env, GIT_INDEX_FILE: index } });
    fs.renameSync(index, path.join(at[0]!, "index"));
  } catch (err) {
    // git too takes away a worktree it could not fill.
    await execFileToFile("git", ["worktree", "remove", "--force", tree], { cwd: repoRoot, env }).catch(() => {});
    throw err;
  }
  // Through a shell, as git does for a hook that names no interpreter.
  if (isExecutable(hook)) await execFileToFile("/bin/sh", ["-c", '"$0" "$@"', hook, "0".repeat(head.length), head, "1"], { cwd: tree, env });
}

function isExecutable(file: string): boolean {
  try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
}
