/**
 * Putting a linked worktree's git directory back. A destroy (destroyGuard.ts) and an archive (worktreeArchive.ts) both
 * take it out of the repository with the tree, so that no `git worktree prune` deletes it; while it is away git gives
 * its name, and lets the branch it had checked out, to any worktree added meanwhile.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "../proc.js";
import { realSpelling } from "./treePolicy.js";

export function moveDir(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** Which folder this is, whatever it is called now: a rename keeps it, one made anew in its place has another. Null when there is none. */
export function folderIdentity(dir: string): string | null {
  const st = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : null;
}

/** Whether a worktree that stands has `branch` checked out, in the repository of the git directory `common`. An entry whose folder is gone holds none; no answer counts as taken. */
export function branchTaken(common: string, branch: string): boolean {
  const env = { ...process.env, LC_ALL: "C" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete (env as NodeJS.ProcessEnv)[k];
  try {
    return execFileSync("git", ["--git-dir", common, "worktree", "list", "--porcelain"], { encoding: "utf-8", env, stdio: ["ignore", "pipe", "ignore"] }).split("\n\n").map((b) => b.split("\n"))
      .some((b) => b.includes(`branch refs/heads/${branch}`) && fs.existsSync(b[0].slice("worktree ".length)));
  } catch {
    return true;
  }
}

/** The git directory (`<common>/worktrees/<id>`) a linked worktree's `.git` file names, there or not; null when `tree` has no such file. */
export function linkedGitDir(tree: string): string | null {
  try {
    const dir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(tree, ".git"), "utf-8"))?.[1].trim();
    const full = dir && path.resolve(tree, dir);
    return full && path.basename(path.dirname(full)) === "worktrees" ? full : null;
  } catch {
    return null;
  }
}

/**
 * `linkedGitDir`, when that directory is this tree's own: it names the tree back. Its name alone proves nothing, since
 * once it is pruned any worktree added later may take the name.
 */
export function ownGitDir(tree: string): string | null {
  const gitDir = linkedGitDir(tree);
  try {
    const link = gitDir && path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "gitdir"), "utf-8").trim());
    return link && realSpelling(path.dirname(link)) === realSpelling(tree) ? gitDir : null;
  } catch {
    return null;
  }
}

/** Write a link file only where it says something else, so a full disk stops no put-back that needs no change. */
function say(file: string, text: string): void {
  try { if (fs.readFileSync(file, "utf-8") === text) return; } catch { /* missing, or not a file yet */ }
  fs.writeFileSync(file, text);
}

/**
 * Move the git directory at `from` to `<common>/worktrees/<id>`, or the first free name after it, linked both ways with
 * the tree now at `tree`, which will stand at `standsAt`. Returns where it is.
 */
export function placeGitDir(o: { from: string; common: string; id: string; tree: string; standsAt: string }): string {
  const dir = path.join(o.common, "worktrees");
  fs.mkdirSync(dir, { recursive: true }); // git removes it with the last worktree
  let admin = path.join(dir, o.id);
  for (let n = 1; fs.existsSync(admin); n++) admin = path.join(dir, `${o.id}${n}`);
  moveDir(o.from, admin);
  say(path.join(admin, "commondir"), "../..\n");
  say(path.join(admin, "gitdir"), `${path.join(o.standsAt, ".git")}\n`);
  say(path.join(o.tree, ".git"), `gitdir: ${admin}\n`);
  return admin;
}
