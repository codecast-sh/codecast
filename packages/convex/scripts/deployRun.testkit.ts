import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real deploy.sh in a throwaway repository, with stand-ins on PATH for everything that would leave it.
const REPO = join(import.meta.dir, "..", "..", "..");
const made: string[] = [];
/** For each test file's own afterAll: a hook registered here would run for the first file that loads this one only. */
export function removeDeployTrees(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** `during` is what happens while the typecheck runs, as shell run in a second clone. `passed` is the commit Land says its
 *  CI passed, and `dirty` leaves an uncommitted backend file in the tree. With `signInHangs`, cast never says who is signed
 *  in, and the key comes from the vault. `files` are committed in the tree with the rest, and with `guarded` the real
 *  hold-guard.ts reads them; without it that check passes, as every other bun script here does. `during` finds the tree
 *  that is deployed in $WORK. `ran` is every bun script the deploy started, in order. */
export function deploy(during: string, o: { passed?: "head" | "other"; dirty?: boolean; signInHangs?: boolean; files?: Record<string, string>; guarded?: boolean } = {}) {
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
  for (const [f, text] of Object.entries(o.files ?? {})) {
    mkdirSync(join(work, f, ".."), { recursive: true });
    writeFileSync(join(work, f), text);
  }
  if (o.guarded) {
    mkdirSync(join(work, "packages/convex/scripts"), { recursive: true });
    cpSync(join(import.meta.dir, "hold-guard.ts"), join(work, "packages/convex/scripts/hold-guard.ts"));
    symlinkSync(join(import.meta.dir, "..", "node_modules"), join(work, "packages/convex/node_modules"));
    writeFileSync(join(work, ".gitignore"), "node_modules\n");
  }
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  git(dir, "clone", "-q", "origin.git", "other");
  mkdirSync(bin);
  const shim = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  const checked = join(dir, "checked");
  if (o.passed) env.CAST_LANDING_CI_SHA = o.passed === "head" ? git(work, "rev-parse", "HEAD").toString().trim() : "0".repeat(40);
  if (o.dirty) { mkdirSync(join(work, "packages/convex/convex"), { recursive: true }); writeFileSync(join(work, "packages/convex/convex/x.ts"), "export {}\n"); }
  const started = join(dir, "started");
  shim("bun", `echo "$1" >> '${started}'; WORK='${work}'; case "$1" in ${o.guarded ? `scripts/hold-guard.ts) exec '${process.execPath}' "$@" ;; ` : ""}scripts/typecheck.ts) touch '${checked}'; cd '${other}' && { ${during}; } ;; esac`);
  shim("npx", `echo "$@" > '${pushed}'`);
  if (o.signInHangs) delete env.CONVEX_SELF_HOSTED_ADMIN_KEY;
  shim("cast", o.signInHangs ? `case "$1 $2" in "teams members") sleep 20 ;; "vault run") while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;; esac` : "exit 0");
  const r = spawnSync("bash", [join(work, "packages/convex/deploy.sh")], { cwd: work, env, encoding: "utf-8" });
  return { code: r.status, stderr: r.stderr, pushed: existsSync(pushed), checked: existsSync(checked), ran: existsSync(started) ? readFileSync(started, "utf-8").trim().split("\n") : [] };
}
