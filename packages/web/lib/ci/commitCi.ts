// A commit's CI as ciVerdicts.show answers it: our own runner's verdicts (`kind: "runner"`, contract v1 in
// shared/contracts/ciVerdict.ts) beside every GitHub run on the same commit. One row per `owner/repo@sha` in the
// `commitCi` collection (hooks/useCommitCi). This file reads that row: what ours says, what GitHub's CI says, whether
// they agree, and how a job and a live run read.
import type { CiFailure } from "@codecast/shared/contracts/ciFailures";

export type CommitCiJob = {
  name: string;
  counts: boolean;
  conclusion: string;
  seconds: number;
  failing: CiFailure[];
  note?: string;
  has_log: boolean;
};

export type CommitCiRun = {
  name: string;
  kind: "workflow" | "suite" | "runner";
  status: string;
  conclusion: string | null;
  url: string | null;
  run_id: string | null;
  host: string | null;
  run_kind: "main" | "landing" | null;
  path?: string | null;
  started_at: number;
  updated_at: number;
  jobs: CommitCiJob[];
};

export type CommitCiRow = { _id: string; repository: string; sha: string; runs: CommitCiRun[]; _cachedAt?: number };

/** The store key of a commit's CI. */
export const commitCiKey = (repository: string, sha: string) => `${repository.toLowerCase()}@${sha.toLowerCase()}`;

export type CiTone = "passed" | "failed" | "running" | "stopped";

/** How a run stands. `stopped`: it ended without judging the commit (our runner's infra failure, a cancelled GitHub run). */
export function runTone(r: Pick<CommitCiRun, "status" | "conclusion">): CiTone {
  if (r.status !== "completed") return "running";
  if (r.conclusion === "success" || r.conclusion === "neutral" || r.conclusion === "skipped") return "passed";
  if (r.conclusion === "failure" || r.conclusion === "timed_out") return "failed";
  return "stopped";
}

/** A partial run (`cast ci run --only`) names itself `<name>-partial`: it ran some jobs, so it never stands for the commit. */
export const isPartial = (r: Pick<CommitCiRun, "name">) => r.name.endsWith("-partial");

const newest = (a: CommitCiRun, b: CommitCiRun) => b.started_at - a.started_at;

/** Our runner's verdicts, whole runs first, each newest first. */
export function ourRuns(row: CommitCiRow | undefined): CommitCiRun[] {
  const runs = (row?.runs ?? []).filter((r) => r.kind === "runner");
  return [...runs.filter((r) => !isPartial(r)).sort(newest), ...runs.filter(isPartial).sort(newest)];
}

/** The verdict that answers for the commit: the newest whole run, else the newest partial one. */
export const ourVerdict = (row: CommitCiRow | undefined): CommitCiRun | null => ourRuns(row)[0] ?? null;

const GITHUB_CI_PATH = ".github/workflows/ci.yml";

/** GitHub's run of the workflow our runner reads (ci.yml): by its file when the row names it, else by its name. */
export function githubCi(row: CommitCiRow | undefined): CommitCiRun | null {
  const workflows = (row?.runs ?? []).filter((r) => r.kind === "workflow").sort(newest);
  return workflows.find((r) => r.path === GITHUB_CI_PATH) ?? workflows.find((r) => !r.path && r.name === "CI") ?? null;
}

/** Every other GitHub run on the commit (releases, desktop builds, an app's suite). */
export function otherRuns(row: CommitCiRow | undefined): CommitCiRun[] {
  const gh = githubCi(row);
  return (row?.runs ?? []).filter((r) => r.kind !== "runner" && r !== gh).sort(newest);
}

export type Agreement = "agree" | "disagree" | "pending" | "unjudged";

/** Whether ours and GitHub's CI say the same about the commit; null when one of them has no run on it. */
export function agreement(ours: CommitCiRun | null, github: CommitCiRun | null): Agreement | null {
  if (!ours || !github) return null;
  const a = runTone(ours);
  const b = runTone(github);
  if (a === "running" || b === "running") return "pending";
  if (a === "stopped" || b === "stopped") return "unjudged";
  return a === b ? "agree" : "disagree";
}

export type JobTone = "passed" | "failed" | "skipped" | "infra";
export const jobTone = (j: Pick<CommitCiJob, "conclusion">): JobTone =>
  j.conclusion === "success" ? "passed" : j.conclusion === "failure" ? "failed" : j.conclusion === "skipped" ? "skipped" : "infra";

/** Jobs that decided the run red, then the ones that ran, then the skipped, each group in the order the runner recorded them. */
export function jobsInOrder(jobs: ReadonlyArray<CommitCiJob>): CommitCiJob[] {
  const red = jobs.filter((j) => jobTone(j) === "failed" || (jobTone(j) === "infra" && j.counts));
  const skipped = jobs.filter((j) => jobTone(j) === "skipped");
  return [...red, ...jobs.filter((j) => !red.includes(j) && !skipped.includes(j)), ...skipped];
}

/** A failure the log names: its test (or its job's note when the log named none). */
export const failureTitle = (f: CiFailure, job: Pick<CommitCiJob, "name" | "note">) => f.test ?? job.note ?? `${job.name} failed`;
export const failureWhere = (f: CiFailure) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : null);

/** Every failing test across the run's jobs, once each, with every job it failed in. A failure the log could not name
 *  (no test, no file) stays its job's own. */
export function failures(run: CommitCiRun): Array<{ jobs: CommitCiJob[]; failure: CiFailure }> {
  const out = new Map<string, { jobs: CommitCiJob[]; failure: CiFailure }>();
  for (const job of run.jobs) {
    for (const f of job.failing) {
      const id = f.test || f.file ? `${f.file ?? ""}|${f.test ?? ""}|${f.assertion ?? ""}` : `job:${job.name}`;
      const held = out.get(id);
      if (!held) out.set(id, { jobs: [job], failure: f });
      else if (!held.jobs.includes(job)) held.jobs.push(job);
    }
  }
  return [...out.values()];
}

/** `1m 58s`, `33s`, `1h 2m`. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ""}`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}m` : ""}`;
}

/** The runner reports an unfinished run at least this often (cli ciRun/command.ts heartbeat). */
export const RUNNER_REPORT_MS = 4 * 60_000;

/** A live run's clock: how long it has run, when it last reported, and whether it has gone quiet past two reports. */
export function liveClock(run: Pick<CommitCiRun, "status" | "started_at" | "updated_at">, now: number) {
  const running = run.status !== "completed";
  return { running, elapsed: Math.max(0, now - run.started_at), since: Math.max(0, now - run.updated_at), quiet: running && now - run.updated_at > 2 * RUNNER_REPORT_MS + 60_000 };
}

/** The mark's words for a run of ours: its state, and the count that explains a red. */
export function ourWords(run: CommitCiRun): string {
  const tone = runTone(run);
  if (tone === "running") return "running";
  if (tone === "stopped") return "did not finish";
  if (tone === "passed") return "passed";
  const red = run.jobs.filter((j) => j.counts && jobTone(j) === "failed").length;
  return red ? `failed · ${red} ${red === 1 ? "job" : "jobs"}` : "failed";
}

/** The page's address: one commit's CI, and the job whose log is open. */
export function commitCiHref(repository: string, sha: string, job?: { run: string; job: string } | null): string {
  const base = `/ci/${repository}/${sha}`;
  return job ? `${base}?run=${encodeURIComponent(job.run)}&job=${encodeURIComponent(job.job)}` : base;
}
