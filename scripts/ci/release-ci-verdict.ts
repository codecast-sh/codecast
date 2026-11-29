#!/usr/bin/env bun
// The CI gate of a CLI release run on codecast's own machines: codecast's own verdict (commit_ci, kind "runner", the
// one `cast ci run` records for a push to main) in place of GitHub's verify job.
//
//   release-ci-verdict.ts pick [--deploy-sha <sha>] [--name codecast-ci]
//       The commit to release: the newest first-parent main commit with a green runner verdict that comes after the
//       last version bump and holds the deploy's commit. Prints {"source_commit", "verdict"} as JSON, or exits 3 when
//       no commit qualifies yet (the driver waits and asks again).
//   release-ci-verdict.ts check --source <sha> [--dry-run] < verdict.json
//       Finalize's gate: the verdict the driver read must be a finished, green runner verdict on the source commit or
//       on a later main commit that holds it. A dry run lets a missing verdict through with a warning (codecast's CI is
//       still in shadow) but still fails a red one.
//
// Verdicts are read with `cast ci show <sha> --json` as the machine's own codecast login.

import { spawnSync } from "node:child_process";

export const RUNNER_NAME = "codecast-ci";

export type VerdictRow = {
  sha?: string;
  name?: string;
  kind?: string;
  status?: string;
  conclusion?: string | null;
  run_kind?: string | null;
  run_id?: string | null;
  host?: string | null;
};

/** Why a verdict does not let `source` publish, or null when it does. `holds(a, b)`: b's history contains a. */
export function verdictProblem(v: VerdictRow | null, source: string, holds: (ancestor: string, descendant: string) => boolean, name = RUNNER_NAME): string | null {
  if (!v || !v.sha) return `no codecast CI verdict on ${source.slice(0, 10)}`;
  if (v.kind !== "runner") return `the verdict is a ${v.kind ?? "?"} row, not codecast's runner`;
  if (v.name !== name) return `the verdict is ${v.name ?? "?"}'s, not ${name}'s`;
  if (v.run_kind && v.run_kind !== "main") return `the verdict is a ${v.run_kind} run, not a push to main`;
  if (v.status !== "completed") return `codecast CI is still ${v.status ?? "running"} on ${v.sha.slice(0, 10)}`;
  if (v.conclusion !== "success") return `codecast CI ended ${v.conclusion ?? "without a conclusion"} on ${v.sha.slice(0, 10)}`;
  if (v.sha !== source && !holds(source, v.sha)) return `the verdict's commit ${v.sha.slice(0, 10)} does not hold ${source.slice(0, 10)}`;
  return null;
}

/** The newest green runner verdict among a commit's runs (`cast ci show --json`'s runs), else the newest of its rows. */
export function runnerRow(show: { sha?: string | null; runs?: VerdictRow[] } | null, name = RUNNER_NAME): VerdictRow | null {
  const rows = (show?.runs ?? []).filter((r) => r.kind === "runner" && r.name === name).map((r) => ({ ...r, sha: show?.sha ?? undefined }));
  return rows.find((r) => r.status === "completed" && r.conclusion === "success") ?? rows.at(-1) ?? null;
}

export type Commit = { sha: string; version: string };

/**
 * The commit `pick` releases: walking main's first parents newest first, the first green one, as long as the walk is
 * still after the last bump (the version main is on) and, given a deploy's commit, still holds it.
 */
export function pickSource(commits: Commit[], mainVersion: string, verdictOf: (sha: string) => VerdictRow | null, holdsDeploy: (sha: string) => boolean, name = RUNNER_NAME): { source: string; verdict: VerdictRow } | null {
  for (const c of commits) {
    if (c.version !== mainVersion || !holdsDeploy(c.sha)) return null;
    const v = verdictOf(c.sha);
    if (!verdictProblem(v, c.sha, () => false, name)) return { source: c.sha, verdict: v! };
  }
  return null;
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

function showOf(sha: string): { sha?: string | null; runs?: VerdictRow[] } | null {
  const [bin, ...pre] = (process.env.CAST_BIN ?? "cast").split(" ").filter(Boolean);
  const r = sh(bin!, [...pre, "ci", "show", sha, "--json", "--repo", "codecast-sh/codecast"]);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const name = flag(args, "--name") ?? RUNNER_NAME;
  if (cmd === "pick") {
    const deploy = flag(args, "--deploy-sha");
    const versionAt = (sha: string) => {
      try { return JSON.parse(sh("git", ["show", `${sha}:packages/cli/package.json`]).out).version as string; } catch { return ""; }
    };
    const shas = sh("git", ["rev-list", "--first-parent", "-n", "300", "origin/main"]).out.split("\n").filter(Boolean);
    const mainVersion = versionAt("origin/main");
    const picked = pickSource(
      shas.map((sha) => ({ sha, get version() { return versionAt(sha); } })),
      mainVersion,
      (sha) => runnerRow(showOf(sha), name),
      (sha) => !deploy || holds(deploy, sha),
      name,
    );
    if (!picked) {
      console.error(`no main commit after the last bump${deploy ? ` that holds ${deploy.slice(0, 10)}` : ""} has a green ${name} verdict yet`);
      process.exit(3);
    }
    console.log(JSON.stringify({ source_commit: picked.source, verdict: picked.verdict }));
  } else if (cmd === "check") {
    const source = flag(args, "--source");
    if (!source || !/^[0-9a-f]{40}$/.test(source)) { console.error("check needs --source <40-hex sha>"); process.exit(2); }
    const text = (await Bun.stdin.text()).trim();
    let v: VerdictRow | null = null;
    if (text) {
      try { v = JSON.parse(text) as VerdictRow; } catch { console.error("::error::ci_verdict is not JSON"); process.exit(1); }
    }
    const problem = verdictProblem(v, source, holds, name);
    if (!problem) {
      console.log(`codecast CI is green on ${v!.sha!.slice(0, 10)} (${v!.run_id ?? "run"} on ${v!.host ?? "?"}), which ${v!.sha === source ? "is" : "holds"} ${source.slice(0, 10)}`);
      process.exit(0);
    }
    if (args.includes("--dry-run") && !v) {
      console.log(`::warning::${problem}; a dry run goes on, a release would stop here`);
      process.exit(0);
    }
    console.error(`::error::${problem}`);
    process.exit(1);
  } else {
    console.error("usage: release-ci-verdict.ts pick [--deploy-sha <sha>] | check --source <sha> [--dry-run]");
    process.exit(2);
  }
}
