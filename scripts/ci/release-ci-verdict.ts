#!/usr/bin/env bun
// The CI gate of a CLI release run on codecast's own machines: codecast's own verdict (commit_ci, kind "runner", the
// one `cast ci run` records for a push to main) in place of GitHub's verify job.
//
//   release-ci-verdict.ts check --source <sha> [--dry-run] < verdict.json
//       Finalize's gate: the verdict the driver read must be a finished, green runner verdict (or the fallback's
//       GitHub ci.yml run) on the source commit or on a later main commit that holds it. A dry run lets a missing verdict through with a warning (codecast's CI is
//       still in shadow) but still fails a red one.
//
// Verdicts are read with `cast ci show <sha> --json` as the machine's own codecast login.

import { spawnSync } from "node:child_process";
import { RUNNER_MIRROR_WORKFLOW, ciConclusionRed, runnerOrFallback, runnerRowOnMain } from "../../packages/shared/contracts/deployTargets";

export const RUNNER_NAME = "codecast-ci";

export type VerdictRow = {
  sha?: string;
  name?: string;
  kind?: string;
  status?: string;
  conclusion?: string | null;
  run_kind?: string | null;
  /** A passed landing run main took as its own verdict (convex ciLeases.ts adoptLanding). */
  main_verdict_at?: number | null;
  run_id?: string | null;
  host?: string | null;
  path?: string | null;
  started_at?: number | null;
  /** GitHub's ci.yml run standing in for a runner that had not judged the commit (decidingRow). */
  fallback?: boolean;
};

/** Why a verdict does not let `source` publish, or null when it does. `holds(a, b)`: b's history contains a. */
export function verdictProblem(v: VerdictRow | null, source: string, holds: (ancestor: string, descendant: string) => boolean, name = RUNNER_NAME): string | null {
  if (!v || !v.sha) return `no codecast CI verdict on ${source.slice(0, 10)}`;
  const mirror = v.kind === "workflow" && v.fallback === true && (v.path ?? "").split("/").pop() === RUNNER_MIRROR_WORKFLOW;
  if (v.kind !== "runner" && !mirror) return `the verdict is a ${v.kind ?? "?"} row, not codecast's runner`;
  if (v.kind === "runner" && v.name !== name) return `the verdict is ${v.name ?? "?"}'s, not ${name}'s`;
  // A landing run counts only when main took it as its own (shared runnerRowOnMain), as for every deploy target.
  if (v.run_kind && v.run_kind !== "main" && !runnerRowOnMain(v)) return `the verdict is a ${v.run_kind} run, not a push to main`;
  if (v.status !== "completed") return `codecast CI is still ${v.status ?? "running"} on ${v.sha.slice(0, 10)}`;
  if (v.conclusion !== "success") return `codecast CI ended ${v.conclusion ?? "without a conclusion"} on ${v.sha.slice(0, 10)}`;
  if (v.sha !== source && !holds(source, v.sha)) return `the verdict's commit ${v.sha.slice(0, 10)} does not hold ${source.slice(0, 10)}`;
  return null;
}

/**
 * The newest green runner verdict on main among a commit's runs (`cast ci show --json`'s runs: its main runs, and a
 * landing run main took as its own), else the newest of those rows.
 */
export function runnerRow(show: { sha?: string | null; runs?: VerdictRow[] } | null, name = RUNNER_NAME): VerdictRow | null {
  const rows = (show?.runs ?? []).filter((r) => r.kind === "runner" && r.name === name && runnerRowOnMain(r)).map((r) => ({ ...r, sha: show?.sha ?? undefined }));
  return rows.find((r) => r.status === "completed" && r.conclusion === "success") ?? rows.at(-1) ?? null;
}

/**
 * The verdict that decides a commit, as the server decides its deploys: the runner's (runnerRow), unless the runner
 * has not judged it RUNNER_FALLBACK_MS after GitHub's run of ci.yml started, when that run stands in, marked fallback.
 */
export function decidingRow(show: { sha?: string | null; runs?: VerdictRow[] } | null, name = RUNNER_NAME, now = Date.now()): VerdictRow | null {
  const runs = (show?.runs ?? []).map((r) => ({ ...r, sha: show?.sha ?? undefined }));
  const own = runs.filter((r) => r.kind === "runner" && r.name === name && runnerRowOnMain(r));
  const github = runs.filter((r) => r.kind === "workflow" && (r.path ?? "").split("/").pop() === RUNNER_MIRROR_WORKFLOW);
  const asRun = (r: VerdictRow) => ({ name: r.name ?? "", status: r.status ?? "", conclusion: r.conclusion ?? null, at: r.started_at ?? 0 });
  const deciding = runnerOrFallback(own, github, now, asRun);
  if (deciding === own || !deciding.length) return runnerRow(show, name);
  return { ...deciding.reduce((a, b) => ((b.started_at ?? 0) >= (a.started_at ?? 0) ? b : a)), fallback: true };
}

/**
 * Where a deciding verdict leaves the release (the driver polls it before finalize): green publishes, red stops it, and anything else (none yet, running, or a
 * run that said nothing: cancelled, infra) is waited on.
 */
export function verdictState(v: VerdictRow | null, source: string, name = RUNNER_NAME): "green" | "red" | "waiting" {
  if (!verdictProblem(v, source, () => false, name)) return "green";
  return v?.status === "completed" && ciConclusionRed(v.conclusion) ? "red" : "waiting";
}

/**
 * Where CI leaves a release of `source`, by the rule finalize's GitHub gate reads runs by: the source's own verdict,
 * else a green verdict on a later main commit that holds it, since the pool runs only the newest commit of a queued
 * chain and marks the ones under it superseded (convex ciLeases.ts), so the source may never get one of its own. While
 * the source's own run is still going it alone decides: a later commit can fix what the source broke and go green
 * first. Later commits count only when the source has no run, or its run ended saying nothing (cancelled,
 * superseded, infra). Red when the source's own run ended red, or, with no green, the newest later run that said
 * something did. `later`: the verdicts of the first-parent main commits after the source that hold it, newest first.
 */
export function chainVerdict(source: string, own: VerdictRow | null, later: Array<VerdictRow | null>, name = RUNNER_NAME): { state: "green" | "red" | "waiting"; row: VerdictRow | null } {
  const decision = sourceDecision(source, own, name);
  if (decision) return decision;
  const green = later.find((v) => v?.sha && verdictState(v, v.sha, name) === "green");
  if (green) return { state: "green", row: green };
  const newest = later.find((v) => v?.sha && !(v.status === "completed" && !ciConclusionRed(v.conclusion)));
  if (newest && verdictState(newest, newest.sha!, name) === "red") return { state: "red", row: newest };
  return { state: "waiting", row: own };
}

function sourceDecision(source: string, own: VerdictRow | null, name: string) {
  const state = verdictState(own, source, name);
  return state !== "waiting" || (own?.sha && own.status !== "completed") ? { state, row: own } : null;
}

/** A running source decides its own outcome. Defer fetching main and starting
 * the parallel CI reads until a descendant could actually decide the release. */
export async function readChainVerdict(source: string, own: VerdictRow | null, later: () => Promise<Array<VerdictRow | null>>) {
  return sourceDecision(source, own, RUNNER_NAME) ?? chainVerdict(source, own, await later());
}

function sh(cmd: string, args: string[], input?: string): { code: number; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf-8", input, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim() };
}
const holds = (ancestor: string, descendant: string) => sh("git", ["merge-base", "--is-ancestor", ancestor, descendant]).code === 0;
const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const name = flag(args, "--name") ?? RUNNER_NAME;
  if (cmd === "check") {
    const source = flag(args, "--source");
    if (!source || !/^[0-9a-f]{40}$/.test(source)) { console.error("check needs --source <40-hex sha>"); process.exit(2); }
    const text = (await Bun.stdin.text()).trim();
    let v: VerdictRow | null = null;
    if (text) {
      try { v = JSON.parse(text) as VerdictRow; } catch { console.error("::error::ci_verdict is not JSON"); process.exit(1); }
    }
    const problem = verdictProblem(v, source, holds, name);
    if (!problem) {
      const by = v!.kind === "runner" ? `${v!.run_id ?? "run"} on ${v!.host ?? "?"}` : `GitHub's ci.yml run ${v!.run_id ?? ""}, standing in for a runner that had not judged it`;
      console.log(`CI is green on ${v!.sha!.slice(0, 10)} (${by}), which ${v!.sha === source ? "is" : "holds"} ${source.slice(0, 10)}`);
      process.exit(0);
    }
    if (args.includes("--dry-run") && !v) {
      console.log(`::warning::${problem}; a dry run goes on, a release would stop here`);
      process.exit(0);
    }
    console.error(`::error::${problem}`);
    process.exit(1);
  } else {
    console.error("usage: release-ci-verdict.ts check --source <sha> [--dry-run]");
    process.exit(2);
  }
}
