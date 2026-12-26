// Fixture helpers for the cloud transfer tests.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

// The developer's real HOME must be untouched by anything the fake ssh runs
// (it executes remote commands locally): every test pins HOME, XDG_CONFIG_HOME,
// GIT_CONFIG_GLOBAL and CODEX_HOME to a temp dir, and these files are compared
// byte for byte afterwards.
const REAL_HOME_WATCH = [".ssh/known_hosts", ".ssh/config", ".gitconfig", ".codecast/git"];

export function snapshotRealHome(realHome: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const rel of REAL_HOME_WATCH) {
    const p = path.join(realHome, rel);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) out[rel] = null;
    else if (st.isDirectory()) {
      const files = fs.readdirSync(p, { recursive: true, encoding: "utf-8" }).sort();
      out[rel] = files.map((f) => {
        const fp = path.join(p, f);
        return `${f}:${fs.lstatSync(fp).isFile() ? fs.readFileSync(fp).toString("base64") : "dir"}`;
      }).join("\n");
    } else out[rel] = fs.readFileSync(p).toString("base64");
  }
  return out;
}

export function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
}

export function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/** What a repository holds, to compare before and after something that must not touch it. */
export function repoState(repo: string) {
  return {
    refs: git(repo, "show-ref"),
    head: fs.readFileSync(path.join(repo, ".git/HEAD")),
    index: fs.readFileSync(path.join(repo, ".git/index")),
    files: git(repo, "diff", "HEAD"),
    fetchHead: fs.existsSync(path.join(repo, ".git/FETCH_HEAD")),
  };
}
