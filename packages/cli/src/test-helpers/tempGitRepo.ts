import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execSync } from "../proc.js";
import { pointCodecastDir } from "./codecastDir.js";

/**
 * A fresh git repo (one commit on main) for every test in the file, with CODECAST_DIR pointed inside it so host
 * state stays per-test. Repos a test makes beside it go in `extraRepos` and are removed with it.
 */
export function useTempGitRepo(prefix: string): { readonly root: string; extraRepos: string[] } {
  let root = "";
  let restoreCodecastDir = () => {};
  const extraRepos: string[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    restoreCodecastDir = pointCodecastDir(path.join(root, "host-state"));
    execSync("git init -q -b main", { cwd: root });
    execSync("git config user.email t@t.t && git config user.name t", { cwd: root });
    fs.writeFileSync(path.join(root, "README.md"), "test\n");
    execSync("git add . && git commit -q -m init", { cwd: root });
  });

  afterEach(() => {
    // git worktree references can survive in the main repo; force-prune.
    try { execSync("git worktree prune", { cwd: root, stdio: "ignore" }); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
    for (const repo of extraRepos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
    restoreCodecastDir();
  });

  return { get root() { return root; }, extraRepos };
}
