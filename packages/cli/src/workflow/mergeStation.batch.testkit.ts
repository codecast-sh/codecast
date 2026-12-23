// Shared world for the batch tests (mergeStation.batch.test.ts, mergeStation.split.test.ts): landings waiting in line
// behind the holder, each a clone's commits on land/<run> with its note, and a pool and line the holder reads.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "../proc.js";
import { setup } from "./mergeStation.testkit";

export type Setup = ReturnType<typeof setup>;
export const RUN = "run_1";
export const fast = { line: { pollMs: 20, checkMs: 0 } };

export const onOrigin = (s: Setup, ref: string) => spawnSync("git", ["--git-dir", s.origin, "rev-parse", "-q", "--verify", ref], { encoding: "utf-8" }).stdout.trim();

/** A clone on another machine, as a holder's Land works in. */
let clones = 0;
export function holderClone(s: Setup): string {
  const dir = join(s.root, `holder-${clones++}`);
  s.git(s.root, "clone", "-q", s.origin, dir);
  for (const [k, v] of [["user.name", "Holder"], ["user.email", "holder@example.com"]]) s.git(dir, "config", k, v);
  return dir;
}

export const MATE_HOLDER = (sha: string, run: string) => `the landing of ${sha.slice(0, 10)} (run ${run}) on host-${run}`;
/** A landing waiting in line: its commits on a branch off main, pushed to land/<run>, and its place with its note. */
export function mate(s: Setup, run: string, commits: Array<[string, string]>, task?: string) {
  const dir = holderClone(s);
  for (const [file, text] of commits) {
    s.write(dir, file, text);
    s.git(dir, "add", file);
    s.git(dir, "commit", "-q", "-m", `${run}: ${file}`);
  }
  const sha = s.git(dir, "rev-parse", "HEAD");
  s.git(dir, "push", "-q", "origin", `${sha}:refs/heads/land/${run}`);
  return { run, sha, count: commits.length, place: { holder: MATE_HOLDER(sha, run), since: Date.now(), note: JSON.stringify({ v: 1, run, ...(task ? { task } : {}), branch: `land/${run}`, sha }) } };
}
/** The line as the holder reads it, and a pool that passes every run (or fails, given "failure"). */
export function line(s: Setup, waiting: Array<{ holder: string; since: number; note?: string }>, conclusion = "success", onRequest?: (n: number) => void) {
  const asks: string[] = [];
  const reads: number[] = [];
  s.answers["/cli/ci/gate"] = () => ({ on: true, name: "acme-ci" });
  s.answers["/cli/repo-lease/history"] = () => { reads.push(1); return { repository: "o/r", holder: null, waiting, grants: [] }; };
  s.answers["/cli/ci/request"] = (b) => { asks.push(b.sha); onRequest?.(asks.length); return { status: "completed", conclusion }; };
  s.answers["/cli/ci/show"] = () => ({ requests: [], runs: conclusion === "failure" ? [{ kind: "runner", run_kind: "landing", name: "acme-ci", status: "completed", conclusion: "failure", started_at: asks.length, jobs: [{ name: "test-cli", conclusion: "failure", failing: [] }] }] : [] });
  return { asks, reads };
}
/** A mate's own station after the holder pushed: it finds its trailer on main before asking the line. */
export async function mateLands(s: Setup, m: { run: string; sha: string }, args: Parameters<Setup["land"]>[1] = fast) {
  s.git(s.work, "fetch", "-q", "origin", `refs/heads/land/${m.run}`);
  const runDir = join(s.root, `run-${m.run}`);
  mkdirSync(runDir, { recursive: true });
  return s.land(m.sha, { ...args, runId: m.run, runDir });
}
export const subjects = (s: Setup, range: string) => s.git(s.work, "log", "--reverse", "--format=%s", range).split("\n").filter(Boolean);
