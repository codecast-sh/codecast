// A repository whose origin is a github.com address served by a bare one on disk: git asks it over its own protocol, with
// a script in ssh's place. So code that asks GitHub what it has runs for real.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export function fakeGithub(root: string, repo: string): { bare: string; env: Record<string, string> } {
  const bare = path.join(root, "github.git");
  const ssh = path.join(root, "github-ssh");
  for (const args of [["init", "-q", "--bare", "-b", "main", bare], ["-C", repo, "remote", "add", "origin", "git@github.com:o/r.git"]]) {
    const r = spawnSync("git", args, { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(r.stderr);
  }
  fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nexec "\${last%% *}" "${bare}"\n`, { mode: 0o755 });
  return { bare, env: { GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple" } };
}
