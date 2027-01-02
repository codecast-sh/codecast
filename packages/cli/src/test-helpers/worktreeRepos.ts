/** Throwaway repositories for the worktree clean-up tests, removed after each test. */
import { afterEach, beforeEach } from "bun:test";
import { execFileSync } from "../proc";
import { isolateCodecastDirEachTest } from "./codecastDir";
import { ownReservationIs } from "./ownReservation";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const made: string[] = [];
export const removeAfterTest = (dir: string): void => { made.push(dir); };

/** Give each test its own codecast folder (the git capability cache is a host file) on a machine read as not reserved, and remove what it made. Call once per test file. */
export function useWorktreeRepos(): void {
  isolateCodecastDirEachTest("wtgc-home-");
  beforeEach(() => ownReservationIs(null));
  afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
}

export function sh(cwd: string, cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repo with an "origin" clone, so origin/main exists and worktrees can be probed. */
export function makeRepo(): { origin: string; repo: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wtgc-"));
  removeAfterTest(dir);
  const origin = path.join(dir, "origin");
  fs.mkdirSync(origin);
  sh(origin, "git", ["init", "-q", "-b", "main"]);
  sh(origin, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]);
  const repo = path.join(dir, "repo");
  sh(dir, "git", ["clone", "-q", origin, repo]);
  return { origin, repo };
}

export function commit(cwd: string, message: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), body);
  sh(cwd, "git", ["add", "-A"]);
  sh(cwd, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message]);
}

/** A worktree of `repo` at `.codecast/worktrees/<name>`, on its own branch. */
export function addWorktree(repo: string, name: string): string {
  const wt = path.join(repo, ".codecast", "worktrees", name);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  sh(repo, "git", ["worktree", "add", "-q", "-b", `codecast/${name}`, wt]);
  return wt;
}
