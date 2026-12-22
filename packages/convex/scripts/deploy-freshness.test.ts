import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real deploy.sh in a throwaway repository, with stand-ins on PATH for everything that would leave it.
const REPO = join(import.meta.dir, "..", "..", "..");
const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

/** `during` is what happens while the typecheck runs, as shell run in a second clone. */
function deploy(during: string) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-fresh-"));
  made.push(dir);
  const [work, other, bin, pushed] = ["work", "other", "bin", "pushed"].map((n) => join(dir, n)) as [string, string, string, string];
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    DEPLOY_NO_INTERACTIVE: "1", CONVEX_FRESHNESS_REMOTE: "origin", CAST_SHIP: "1",
    CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:9", CONVEX_SELF_HOSTED_ADMIN_KEY: "stand-in",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "work");
  git(work, "checkout", "-q", "-B", "main");
  for (const f of ["packages/convex/deploy.sh", "scripts/convex-base-remote.sh", "scripts/convex-prod-env.sh"]) {
    mkdirSync(join(work, f, ".."), { recursive: true });
    cpSync(join(REPO, f), join(work, f));
  }
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  git(dir, "clone", "-q", "origin.git", "other");
  mkdirSync(bin);
  const shim = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  shim("bun", `case "$1" in scripts/typecheck.ts) cd '${other}' && { ${during}; } ;; esac`);
  shim("npx", `echo "$@" > '${pushed}'`);
  shim("cast", "exit 0");
  const r = spawnSync("bash", [join(work, "packages/convex/deploy.sh")], { cwd: work, env, encoding: "utf-8" });
  return { code: r.status, stderr: r.stderr, pushed: existsSync(pushed) };
}

describe("deploy.sh and a main that moves", () => {
  test("pushes when main stood still while it typechecked", () => {
    expect(deploy("true")).toMatchObject({ code: 0, pushed: true });
  });

  test("refuses when main moved while it typechecked, naming what it would have deleted", () => {
    const r = deploy("git commit -q --allow-empty -m 'landed meanwhile' && git push -q origin main");
    expect(r).toMatchObject({ code: 1, pushed: false });
    expect(r.stderr).toContain("BEHIND origin/main");
    expect(r.stderr).toContain("landed meanwhile");
  });
});
