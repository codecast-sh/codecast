import * as fs from "node:fs";
import * as path from "node:path";
import { WORKTREES_DIR } from "./trash.js";

/**
 * The folder a repository's worktrees sit in, made with an ignore file beside it so that a search of the checkout skips
 * them. The repository's own `.codecast/*` rule is not enough: the grep Claude Code puts in its shells matches a rule
 * with a slash only from the folder a search starts in, so one that names the checkout by its full path, or as `..`, read
 * every worktree (2026-12-30, a host with 179 of them, its disk at its limit). A rule without a slash holds however the
 * search is written, and a worktree named in it is searched as ever. The file ignores itself; one that is there stays.
 */
export async function makeWorktreesDir(repoRoot: string): Promise<void> {
  const dir = path.join(repoRoot, WORKTREES_DIR);
  await fs.promises.mkdir(dir, { recursive: true });
  // Only a help to searches: a folder it cannot be written in still takes worktrees.
  await fs.promises.writeFile(path.join(path.dirname(dir), ".gitignore"), "# Worktrees are searched by name only.\nworktrees/\n.gitignore\n", { flag: "wx" }).catch(() => {});
}
