/**
 * The checkout a folder belongs to, read from `.git` on disk without a git
 * subprocess: the nearest ancestor holding `.git`. A linked worktree's `.git`
 * is a file naming `<checkout>/.git/worktrees/<name>`, and it folds into that
 * checkout, the way the server's git_root does. Codex keeps its worktrees
 * under ~/.codex/worktrees, outside the checkout, so a path prefix alone
 * cannot tell they belong to it. Leaf module (fs and path only): the sync
 * scope gate imports it.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type CheckoutRoot = { root: string; gitDir: string } | null;

const cache = new Map<string, CheckoutRoot>();

/**
 * What the folder pickers say about one folder: whether it is a repository
 * (a `.git` directory, or the `.git` file of a linked worktree) and, for a
 * linked worktree, the checkout it was made from. Only the folder's own
 * `.git` counts: unlike checkoutRootOf it never walks up, so a plain folder
 * inside a repository (or inside a home folder kept under git) stays a folder.
 */
export async function gitInfoOf(folder: string): Promise<{ repo: boolean; checkout?: string }> {
  const dotGit = path.join(folder, ".git");
  let stat: fs.Stats;
  try { stat = await fs.promises.stat(dotGit); } catch { return { repo: false }; }
  if (!stat.isFile()) return { repo: stat.isDirectory() };
  let text = "";
  try { text = await fs.promises.readFile(dotGit, "utf8"); } catch {}
  const common = worktreeCheckoutOf(folder, text);
  return common ? { repo: true, checkout: common } : { repo: true };
}

/** The checkout a linked worktree's `.git` file (its text) points back to,
 *  or null for any other `.git` file (a submodule, a separate git dir). A
 *  relative pointer (worktree.useRelativePaths) resolves against the folder.
 *  A pointer left by a checkout that moved still names the old path, as it
 *  always has for the sync scope: a "Never share" on that path keeps
 *  covering the worktree rather than letting it upload.
 *  The sync scope and the pickers both read it here, so they never disagree
 *  about which checkout covers a worktree. */
function worktreeCheckoutOf(folder: string, dotGitText: string): string | null {
  const pointer = dotGitText.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!pointer) return null;
  return path.resolve(folder, pointer).match(/^(.*)\/\.git\/worktrees\/[^/]+$/)?.[1] ?? null;
}

export function checkoutRootOf(folder: string): CheckoutRoot {
  if (cache.has(folder)) return cache.get(folder)!;
  let found: CheckoutRoot = null;
  for (let dir = folder; dir && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    let stat: fs.Stats | null = null;
    try { stat = fs.statSync(dotGit); } catch {}
    // A `.git` directory without HEAD is not a repository to git (a stray
    // folder holding hooks/ and info/ was found inside a real checkout), so
    // the walk keeps going up to the checkout git itself would name.
    if (stat?.isDirectory() && fs.existsSync(path.join(dotGit, "HEAD"))) { found = { root: dir, gitDir: dotGit }; break; }
    if (stat?.isFile()) {
      let text = "";
      try { text = fs.readFileSync(dotGit, "utf8"); } catch {}
      const common = worktreeCheckoutOf(dir, text);
      if (common) { found = { root: common, gitDir: path.join(common, ".git") }; break; }
    }
  }
  if (cache.size > 5000) cache.clear();
  cache.set(folder, found);
  return found;
}
