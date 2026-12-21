import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "./proc.js";

const gitOut = (cwd: string, args: string[]): string | null => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: 10_000 });
  const out = String(r.stdout ?? "").trim();
  return r.status === 0 && out ? out : null;
};

/**
 * Where a repository's deploys run on this machine: its main checkout, whichever of its worktrees `root` is. A worktree
 * is removed once its work lands (ct-113171: dp-6357 was sent to a change run's destroyed worktree); the main checkout
 * stays, keeps the env sends need, and a send fetches and runs the commit it sends (deployAtCommit.ts). A root outside
 * git, or in a bare repository's worktree, is its own.
 */
export function deployCheckout(root: string): string {
  const common = gitOut(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common && path.basename(common) === ".git" ? path.dirname(common) : root;
}

/**
 * The live checkout a deploy published with `root` runs in, or null when this machine has none. A root that is gone (a
 * worktree removed after landing, published before deployCheckout) resolves through its nearest surviving directory
 * inside the same repository, as a worktree under the main checkout's `.codecast/worktrees` does.
 */
export function liveDeployCheckout(root: string): string | null {
  if (fs.existsSync(root)) return deployCheckout(root);
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!fs.existsSync(dir)) continue;
    const top = gitOut(dir, ["rev-parse", "--show-toplevel"]);
    return top ? deployCheckout(top) : null;
  }
  return null;
}
