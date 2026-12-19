// A run's checkout can go while one of its stations still works in it: ct-114604's session saw its change land and
// destroyed its worktree while Go live waited on the deploy, every git and cast call there failed from then on, and
// the wait missed dp-7313 going live and stopped at Deploy stuck four hours in. Reads that only need the repository
// (fetch, ancestry, the server's records) go to its main checkout once the station's own is gone.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

/** The directory to work in now: `cwd` while it exists, else the repository's main checkout, read while `cwd` still
 *  existed (the first entry `git worktree list` prints), else `cwd` as it was. */
export function checkoutOrMain(cwd: string): () => string {
  const listed = spawnSync("git", ["-C", cwd, "worktree", "list", "--porcelain"], { encoding: "utf-8", timeout: 10_000 });
  const main = listed.status === 0 ? /^worktree (.+)$/m.exec(listed.stdout ?? "")?.[1] ?? null : null;
  return () => (fs.existsSync(cwd) || !main || !fs.existsSync(main) ? cwd : main);
}
