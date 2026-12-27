import * as path from "node:path";
import { spawnSync } from "./proc.js";

/**
 * The checkout a worktree was made from: the directory holding the shared
 * git dir. Null for a tree that is its own main checkout, or outside git.
 */
export function mainCheckoutOf(root: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf-8", timeout: 10_000 });
  const common = (r.stdout ?? "").trim();
  if (!common || path.basename(common) !== ".git") return null;
  const main = path.dirname(common);
  return path.resolve(main) === path.resolve(root) ? null : main;
}
