#!/usr/bin/env bun
// Does codecast's own runner plan the job runners GitHub ran? For the last N completed CI runs of codecast-sh/codecast
// (push and pull_request), read the changed paths GitHub's code_paths job listed in its log, plan the commit with
// planCommit on those paths, and compare the runners each side started (by GitHub's job names). Prints one line per
// run and exits 1 on any disagreement.
//
//   bun scripts/ci/own-ci-plan-vs-github.ts [--push N] [--pr N]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCiConfig } from "../../packages/shared/contracts/ciConfig";
import { planCommit } from "../../packages/shared/contracts/ciPlan";
import type { Workflow } from "../../packages/shared/contracts/ciWorkflow";
import { classifyChangedPaths, computerScope, injectionScope } from "./changed-path-scope";

const REPO = "codecast-sh/codecast";
const ROOT = join(import.meta.dir, "..", "..");
const parsed = parseCiConfig(Bun.TOML.parse(readFileSync(join(ROOT, ".codecast/ci.toml"), "utf8")));
if ("problems" in parsed) throw new Error(parsed.problems.join("; "));
const config = parsed.config;

const arg = (name: string, dflt: number) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : dflt;
};

function gh(args: string[]): string {
  const r = Bun.spawnSync(["gh", ...args], { timeout: 120_000 });
  if (r.exitCode !== 0) throw new Error(`gh ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

/** The commit's own ci.yml: a run is planned against the workflow it ran, not today's. */
function workflowAt(sha: string): Workflow | null {
  const r = Bun.spawnSync(["git", "show", `${sha}:.github/workflows/ci.yml`], { cwd: ROOT });
  return r.exitCode === 0 ? (Bun.YAML.parse(r.stdout.toString()) as Workflow) : null;
}

function outputs(changed: string[]): Record<string, string> {
  const flags = { ...classifyChangedPaths(changed).flags, run_test_computer: computerScope(changed), run_test_injection: injectionScope(changed) };
  return Object.fromEntries(Object.entries(flags).map(([k, v]) => [k, v ? "true" : "false"]));
}

type Run = { databaseId: number; headSha: string; event: string; conclusion: string; headBranch: string };
const runs = (event: string, n: number): Run[] =>
  (JSON.parse(gh(["run", "list", "-R", REPO, "--workflow", "ci.yml", "--event", event, "--status", "completed", "-L", String(n * 2), "--json", "databaseId,headSha,event,conclusion,headBranch"])) as Run[])
    .filter((r) => r.conclusion !== "cancelled")
    .slice(0, n);

let disagree = 0;
let compared = 0;
for (const run of [...runs("push", arg("--push", 20)), ...runs("pull_request", arg("--pr", 10))]) {
  const jobs = JSON.parse(gh(["run", "view", String(run.databaseId), "-R", REPO, "--json", "jobs"])).jobs as Array<{ databaseId: number; name: string; conclusion: string }>;
  const cp = jobs.find((j) => j.name === "classify changed paths");
  if (!cp) { console.log(`${run.headSha.slice(0, 10)} ${run.event}: no code_paths job, skipped`); continue; }
  const log = gh(["run", "view", "-R", REPO, "--job", String(cp.databaseId), "--log"]);
  // The "List changed paths" step prints the list after "Changed paths:"; the classify step follows it.
  const lines = log.split("\n").map((l) => l.split("\t").pop()!.replace(/^\S+Z /, ""));
  const at = lines.findIndex((l) => l === "Changed paths:");
  const end = lines.findIndex((l, i) => i > at && /^##\[group\]Run /.test(l));
  const changed = at < 0 ? [] : lines.slice(at + 1, end < 0 ? undefined : end).filter((l) => l && !l.startsWith("##["));
  const diffing = /Diffing (\w+)\.\.(\w+)/.exec(log);
  const workflow = workflowAt(run.headSha);
  if (!workflow) { console.log(`${run.headSha.slice(0, 10)} ${run.event}: commit not in this clone (git fetch), skipped`); continue; }
  const event = run.event as "push" | "pull_request";
  const plan = planCommit(workflow, config, {
    event, repository: REPO, sha: run.headSha, branch: "main",
    ...(event === "push" ? { before: diffing?.[1] } : { pullRequest: { baseSha: diffing?.[1] ?? "", headSha: run.headSha, baseRef: "main", headRef: run.headBranch } }),
  }, { changed, resolve: (job) => (job === "code_paths" ? { outputs: outputs(changed) } : {}) });
  const ours = new Set(plan.jobs.flatMap((j) => j.runs.map((r) => r.name)));
  const theirs = new Set(jobs.filter((j) => j.conclusion !== "skipped").map((j) => j.name));
  const onlyOurs = [...ours].filter((n) => !theirs.has(n));
  const onlyTheirs = [...theirs].filter((n) => !ours.has(n));
  compared++;
  const ok = !onlyOurs.length && !onlyTheirs.length;
  if (!ok) disagree++;
  console.log(`${run.headSha.slice(0, 10)} ${event.padEnd(12)} ${String(changed.length).padStart(4)} paths  ${ours.size} runners  ${ok ? "agree" : `DISAGREE ours-only=[${onlyOurs.join(", ")}] github-only=[${onlyTheirs.join(", ")}]`}`);
}
console.log(`\n${compared - disagree} of ${compared} runs planned the same job runners as GitHub`);
process.exit(disagree ? 1 : 0);
