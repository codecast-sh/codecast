// One commit's CI on one host: the jobs the commit's own ci.yml runs for its push or pull_request event, on this
// host's OS lane, with what .codecast/ci.toml adds. The result is one verdict directory (`verdict.json` and
// `jobs/<job>.log`, contract v1 in shared/contracts/ciVerdict.ts) that `cast ci record` stores.
//
// Jobs run in `needs` order, as GitHub runs them: a job starts when what it needs has finished and its `if:` holds
// (ciWorkflow.jobStarts); its matrix runners start up to ci.toml's parallel_jobs at once, each in a checkout of its
// own; a job's `outputs` (code_paths' flags) feed the conditions of what comes after; `verify`'s `needs.*.result`
// sees what GitHub's would. Steps come from the commit's ci.yml, `uses:` resolved here: checkout is ours, setup-bun
// and setup-node pin tools, local composite actions expand into their steps, actions/cache restores and saves against
// the host's cache store (cache.ts), artifact uploads are left out, and any other action is infra unless ci.toml says how to run or skip it. A job
// ci.toml mirrors by hand runs its listed steps and carries the hashes of the ci.yml definitions they were written
// against: when the commit's definition hashes differently the verdict says so on that job. A listed step that names
// the ci.yml step it stands in for (`ci`) runs only while the commit's ci.yml job still has that step.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { canonicalJson, jobSecrets, type CiConfig } from "@codecast/shared/contracts/ciConfig";
import { parseFailures, type CiFailure } from "@codecast/shared/contracts/ciFailures";
import type { RunnerJobConclusion, RunnerVerdict, RunnerVerdictJob } from "@codecast/shared/contracts/ciVerdict";
import {
  baseContext, condition, dispatchInputs, expandMatrix, ExprError, foldResults, jobDisplayName, jobOrder, jobStarts, needsContext, needsOf,
  resolveValue, interpolate, runnerOs, truthy, workflowTriggers,
  type ExprContext, type JobOs, type JobResult, type Matrix, type NeedsState, type RunFacts, type Workflow, type WorkflowJob, type WorkflowStep,
} from "@codecast/shared/contracts/ciWorkflow";
import { JobLog, setupTimeout, type Executor } from "./executor.js";
import type { Masker } from "./mask.js";
import { mintAppToken } from "./githubApp.js";
import { cachePaths, cacheStore, cacheVersion, entryName, formatBytes, listArgv, packArgv, pickEntry, unpackArgvs, type CachePath, type CacheStore } from "./cache.js";

export type RunInput = {
  repository: string;
  sha: string;
  event: "push" | "pull_request" | "workflow_dispatch";
  /** The workflow file to run, repo-relative (a release's own workflow); ci.toml's `workflow` when not given. */
  workflow?: string;
  /** A workflow_dispatch run's inputs, as given (dispatchInputs types them against the workflow). */
  inputs?: Record<string, string>;
  /** A push's previous head (github.event.before); its first parent when not given. */
  before?: string;
  /** A pull request's base (main's tip it merges onto). */
  base?: string;
  /** A landing candidate's branch name (github.head_ref). */
  headRef?: string;
  /** Where checkouts clone from: the host's bare mirror, or a local repository. */
  source: string;
  out: string;
  id: string;
  host: string;
  lane: JobOs;
  config: CiConfig;
  /** The cache store actions/cache reads and (on a push) writes: `s3://bucket` or `dir:/path` (cache.ts). None: caches miss. */
  cache?: string;
  /** Every secret value the runner may hand out; each job gets only those ci.toml grants it. */
  secrets: Record<string, string>;
  executor: Executor;
  masker: Masker;
  /** Only these jobs (and what they need); the verdict is then partial and never recorded as the sha's. */
  only?: string[];
  say?: (line: string) => void;
  /** Called whenever the verdict changes (a heartbeat records it). */
  onVerdict?: (v: RunnerVerdict) => void;
};

export type RunOutcome = { triggered: false; why: string } | { triggered: true; verdict: RunnerVerdict };

const ZERO = "0000000000000000000000000000000000000000";
const repoName = (repository: string) => repository.split("/")[1]!;

/** A verdict job name (contract: [\w.-]+) for one runner: the job id, then its matrix values. */
export function runnerName(job: string, matrix: Matrix, many: boolean): string {
  if (!many) return job;
  const flat = (v: unknown): string => (v && typeof v === "object" ? Object.values(v).map(flat).join("-") : String(v));
  return `${job}.${Object.values(matrix).map(flat).join("-").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "")}`;
}

/** $GITHUB_OUTPUT / $GITHUB_ENV text: `k=v` lines and `k<<DELIM` heredocs. */
export function parseCommandFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heredoc = /^([^=<\s]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i] !== heredoc[2]; i++) body.push(lines[i]!);
      out[heredoc[1]!] = body.join("\n");
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/**
 * The run's conclusion. A counted job that failed on its own (none of what it needs was infra) makes it red. A
 * counted job the runner could not run, or one that failed only because something it needs was infra (verify
 * after an infra job), makes it infra: the runner's failure, never the commit's. Otherwise green.
 */
export function runConclusion(jobs: Array<RunnerVerdictJob & { job: string }>, needsInfra: (job: string) => boolean): "success" | "failure" | "infra" {
  const counted = jobs.filter((j) => j.counts);
  if (counted.some((j) => j.conclusion === "failure" && !needsInfra(j.job))) return "failure";
  if (counted.some((j) => j.conclusion === "infra" || (j.conclusion === "failure" && needsInfra(j.job)))) return "infra";
  return "success";
}

type StepRecord = { outputs: Record<string, string>; outcome: string; conclusion: string };
type RunnerResult = { conclusion: RunnerJobConclusion; note?: string; outputs: Record<string, string>; failing?: CiFailure[] };

class Infra extends Error {}

/** GitHub's own rule for a job id. A job id names its log file, which the runner writes outside the sandbox. */
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
export function badJobIds(jobIds: string[]): string[] {
  return jobIds.filter((id) => !JOB_ID.test(id));
}


/** The checkout a runner works in, as the run user: a clone sharing the source's objects, at the commit GitHub would check out. */
async function checkout(ex: Executor, input: RunInput, dir: string): Promise<{ root: string; headSha: string } | { refused: string } | { conflicts: string[] }> {
  const root = path.join(dir, repoName(input.repository));
  ex.mkdirs([dir]);
  const clone = await ex.gitAsync(["clone", "-q", "--shared", "--no-checkout", input.source, root], dir, 3 * setupTimeout());
  if (clone.code !== 0) throw new Infra(`clone: ${clone.err}`);
  if (input.event !== "pull_request") {
    const co = await ex.gitAsync(["checkout", "-q", "--detach", input.sha], root);
    if (co.code !== 0) throw new Infra(`checkout ${input.sha}: ${co.err}`);
    // GitHub's checkout of a push fetches the pushed sha as origin/main: for the commit's own tests origin/main is
    // that commit, never a later main.
    const ref = await ex.gitAsync(["update-ref", `refs/remotes/origin/${input.config.branch}`, input.sha], root);
    if (ref.code !== 0) throw new Infra(`origin/${input.config.branch}: ${ref.err}`);
    return { root, headSha: input.sha };
  }
  // A pull request runs on GitHub's merge ref: the head merged onto the base, so HEAD~1 is the base's tip.
  const base = input.base!;
  if ((await ex.gitAsync(["update-ref", `refs/remotes/origin/${input.config.branch}`, base], root)).code !== 0) throw new Infra(`no base ${base} in the mirror`);
  const co = await ex.gitAsync(["checkout", "-q", "--detach", base], root);
  if (co.code !== 0) throw new Infra(`checkout ${base}: ${co.err}`);
  if ((await ex.gitAsync(["merge-base", "--is-ancestor", input.sha, base], root)).code === 0) return { refused: `${input.sha.slice(0, 10)} is already on ${input.config.branch}: nothing to land` };
  const merge = await ex.gitAsync(["-c", "user.name=codecast CI", "-c", "user.email=ci@codecast.sh", "merge", "--no-ff", "--no-edit", "-q", input.sha], root);
  if (merge.code !== 0) {
    const files = (await ex.gitAsync(["diff", "--name-only", "--diff-filter=U"], root)).out.split("\n").filter(Boolean);
    if (!files.length) throw new Infra(`merge onto ${input.config.branch}: ${merge.err || merge.out}`);
    return { conflicts: files };
  }
  return { root, headSha: (await ex.gitAsync(["rev-parse", "HEAD"], root)).out };
}

/** The commit's own workflow (read as the run user from a checkout of it) and the files the event changed. */
function readCommit(ex: Executor, input: RunInput, root: string): { workflow: Workflow; changed: string[] | null; before: string } {
  const file = input.workflow ?? input.config.workflow;
  const text = ex.readRunFile(path.join(root, file), 1024 * 1024);
  if (text === null) throw new Infra(`${file} is not a regular file in this commit`);
  const workflow = Bun.YAML.parse(text) as Workflow;
  if (!workflow?.jobs || typeof workflow.jobs !== "object") throw new Infra(`${file} has no jobs`);
  // A dispatch changes no files: every path filter is moot, as on GitHub.
  if (input.event === "workflow_dispatch") return { workflow, changed: null, before: ZERO };
  const before = input.event === "push" ? (input.before ?? (ex.git(["rev-parse", "--verify", "-q", `${input.sha}^`], root).out || ZERO)) : input.base!;
  const from = input.event === "push" ? before : ex.git(["merge-base", input.base!, input.sha], root).out;
  if (!from || from === ZERO) return { workflow, changed: null, before };
  const diff = ex.git(["diff", "--name-only", "--no-renames", from, input.sha], root);
  return { workflow, changed: diff.code === 0 ? diff.out.split("\n").filter(Boolean) : null, before };
}

export async function runCommit(input: RunInput): Promise<RunOutcome> {
  const { executor: ex, config, masker } = input;
  const say = (l: string) => input.say?.(masker.apply(l));
  // GitHub's layout is work/<repo>/<repo>: the failure parser strips exactly two levels under work/, so each checkout
  // sits at work/<runner>/<repo>. The slot is this run's alone, and its home is wiped at every start. A runner's path is
  // the same on every run, as GitHub's is: caches that key files by absolute path (eslint's) hit only then.
  const work = path.join(ex.home, "work");
  mkdirSync(path.join(input.out, "jobs"), { recursive: true });
  const verdict: RunnerVerdict = {
    version: 1,
    repository: input.repository,
    sha: input.sha,
    name: `${input.lane === "linux" ? config.name : `${config.name}-${input.lane}`}${input.only ? "-partial" : ""}`,
    kind: input.event === "pull_request" ? "landing" : "main",
    host: input.host,
    run_id: `castci-${input.id}`,
    started_at: Date.now(),
    status: "in_progress",
    jobs: [],
  };
  const write = () => {
    const tmp = path.join(input.out, `.verdict.json.${process.pid}`);
    writeFileSync(tmp, `${masker.apply(JSON.stringify(verdict, null, 2))}\n`);
    renameSync(tmp, path.join(input.out, "verdict.json"));
    input.onVerdict?.(verdict);
  };
  const results = new Map<string, RunnerVerdictJob & { job: string; order: number }>();
  const record = (j: RunnerVerdictJob & { job: string; order: number }) => {
    results.set(j.name, j);
    verdict.jobs = [...results.values()].sort((a, b) => a.order - b.order).map(({ job: _j, order: _o, ...rest }) => rest);
    write();
    say(`${j.name}: ${j.conclusion}${j.note ? ` (${j.note})` : ""}`);
  };
  write();

  let infraJobs = new Set<string>();
  let workflow: Workflow | null = null;
  try {
    const probe = await checkout(ex, input, path.join(work, "_plan"));
    if ("refused" in probe) throw new Infra(probe.refused);
    if ("conflicts" in probe) {
      const note = `conflicts with ${config.branch}: ${probe.conflicts.join(", ")}`.slice(0, 2000);
      writeFileSync(path.join(input.out, "jobs", "merge.log"), masker.apply(`${new Date().toISOString()} ##[error]${note}\n`));
      record({ job: "merge", order: 0, name: "merge", counts: true, conclusion: "failure", seconds: 0, failing: [{ job: "merge", test: `merge onto ${config.branch}`, assertion: note, file: null, line: null, excerpt: note }], log: "jobs/merge.log", note });
      verdict.conclusion = "failure";
      return { triggered: true, verdict: finish() };
    }
    const commit = readCommit(ex, input, probe.root);
    workflow = commit.workflow;
    const trig = workflowTriggers(workflow, input.event, { branch: config.branch, changed: commit.changed });
    if (!trig.runs && !input.only) return { triggered: false, why: trig.why };
    let inputs: Record<string, string | boolean> | undefined;
    if (input.event === "workflow_dispatch") {
      const d = dispatchInputs(workflow, input.inputs ?? {});
      if ("problem" in d) throw new Infra(`dispatch: ${d.problem}`);
      inputs = d.inputs;
    }
    const facts: RunFacts = {
      event: input.event,
      repository: input.repository,
      sha: probe.headSha,
      branch: config.branch,
      before: commit.before,
      ...(input.event === "pull_request" ? { pullRequest: { baseSha: input.base!, headSha: input.sha, baseRef: config.branch, headRef: input.headRef ?? "" } } : {}),
      os: input.lane,
      vars: config.vars,
      ...(inputs ? { inputs } : {}),
    };
    infraJobs = await runJobs(input, workflow, facts, work, record, say);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    say(`the runner broke: ${msg}`);
    writeFileSync(path.join(input.out, "jobs", "runner.log"), masker.apply(`${new Date().toISOString()} ${err instanceof Error ? (err.stack ?? msg) : msg}\n`), { flag: "a" });
    verdict.conclusion = "infra";
  } finally {
    try { ex.cleanup(work); } catch (err) { say(`cleanup: ${err instanceof Error ? err.message : String(err)}`); }
  }
  if (!verdict.conclusion) {
    const wf = workflow!;
    const ancestors = (job: string): string[] => { const out = new Set<string>(); const walk = (j: string) => { for (const n of needsOf(wf.jobs[j] ?? {})) if (!out.has(n)) { out.add(n); walk(n); } }; walk(job); return [...out]; };
    verdict.conclusion = runConclusion([...results.values()], (job) => ancestors(job).some((a) => infraJobs.has(a)));
  }
  return { triggered: true, verdict: finish() };

  function finish(): RunnerVerdict {
    verdict.status = "completed";
    verdict.finished_at = Date.now();
    write();
    say(`${input.sha.slice(0, 10)}: ${verdict.conclusion} in ${Math.round((verdict.finished_at - verdict.started_at) / 1000)}s`);
    return verdict;
  }
}

/** Every job of the lane, in needs order and up to parallel_jobs runners at once. Returns the jobs that ended infra. */
async function runJobs(
  input: RunInput,
  workflow: Workflow,
  facts: RunFacts,
  work: string,
  record: (j: RunnerVerdictJob & { job: string; order: number }) => void,
  say: (l: string) => void,
): Promise<Set<string>> {
  const { config } = input;
  const order = jobOrder(workflow);
  const bad = badJobIds(order);
  if (bad.length) throw new Infra(`ci.yml job ids ${bad.map((b) => JSON.stringify(b)).join(", ")} break GitHub's rule (a letter or _, then letters, digits, _ or -)`);
  const ctx0 = baseContext(workflow, facts);
  const osOf = (id: string): JobOs | null => config.jobs[id]?.os ?? runnerOs(workflow.jobs[id]!["runs-on"]);
  // The lane's own jobs, and what they need wherever it would run on GitHub: a need runs here, without counting.
  const wanted = order.filter((id) => (input.only ? input.only.includes(id) : osOf(id) === input.lane));
  const lane = new Set<string>();
  const add = (id: string) => { if (lane.has(id)) return; lane.add(id); for (const n of needsOf(workflow.jobs[id]!)) add(n); };
  wanted.forEach(add);
  const own = new Set(wanted);

  const state: NeedsState = {};
  const infra = new Set<string>();
  const started = new Set<string>();
  // Each concurrent runner holds one of parallel_jobs runner indexes: its own cores and its own ports.
  const free = Array.from({ length: config.parallel_jobs }, (_, i) => config.parallel_jobs - 1 - i);
  const waiters: Array<() => void> = [];
  const take = async () => { while (free.length === 0) await new Promise<void>((r) => waiters.push(r)); return free.pop()!; };
  const give = (i: number) => { free.push(i); waiters.shift()?.(); };

  const runJob = async (id: string) => {
    const job = workflow.jobs[id]!;
    const c = config.jobs[id] ?? {};
    const index = order.indexOf(id) * 1000;
    const ownNote = own.has(id) ? undefined : `run on ${input.lane} as a need of this lane's jobs`;
    const skippedEntry = (note: string) => {
      const log = `jobs/${id}.log`;
      writeFileSync(path.join(input.out, log), `${new Date().toISOString()} ${note}\n`);
      record({ job: id, order: index, name: id, counts: false, conclusion: "skipped", seconds: 0, failing: [], log, note });
    };
    let starts: boolean;
    try {
      starts = jobStarts(workflow, id, state, ctx0);
    } catch (err) {
      starts = false;
      infra.add(id);
      record({ job: id, order: index, name: id, counts: true, conclusion: "infra", seconds: 0, failing: [], note: `if: ${err instanceof Error ? err.message : String(err)}` });
      state[id] = { result: "failure", outputs: {} };
      return;
    }
    if (!starts) {
      state[id] = { result: "skipped", outputs: {} };
      skippedEntry(job.if !== undefined ? `skipped: if: ${String(job.if)}` : "skipped: a job it needs did not succeed");
      return;
    }
    if (c.skip) {
      state[id] = { result: "skipped", outputs: {} };
      skippedEntry(`not run by codecast's runner: ${c.skip}`);
      return;
    }
    const jctx: ExprContext = { ...ctx0, needs: needsContext(job, state) };
    let matrices: Matrix[];
    try {
      matrices = expandMatrix(job.strategy?.matrix, jctx);
    } catch (err) {
      infra.add(id);
      state[id] = { result: "failure", outputs: {} };
      record({ job: id, order: index, name: id, counts: true, conclusion: "infra", seconds: 0, failing: [], note: `matrix: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    const many = !!job.strategy?.matrix;
    const outcomes = await Promise.all(matrices.map(async (matrix, k) => {
      const runner = await take();
      try {
        const name = runnerName(id, matrix, many);
        const mctx = { ...jctx, matrix };
        const counts = own.has(id) && (c.counts ?? !truthy(resolveValue(job["continue-on-error"] ?? false, mctx)));
        const t0 = Date.now();
        const log = `jobs/${name}.log`;
        const jl = new JobLog(path.join(input.out, log), input.masker.apply);
        const display = jobDisplayName(id, job, matrix, mctx);
        jl.line(`##[group]codecast CI: ${display} on ${input.host} (${input.executor.sandboxed ? `slot ${input.executor.slot}` : "unsandboxed"})`);
        jl.line("##[endgroup]");
        let r: RunnerResult;
        try {
          r = await runRunner(input, workflow, id, job, matrix, k, runner, mctx, path.join(work, name), jl, t0);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          jl.line(`##[error]codecast's runner could not run this job: ${msg}`);
          r = { conclusion: "infra", note: `runner: ${msg}`.slice(0, 300), outputs: {} };
        }
        await jl.close();
        const text = readFileSync(path.join(input.out, log), "utf-8");
        const failing = r.conclusion === "failure" ? (r.failing ?? parseFailures(name, text)) : [];
        const note = [ownNote, r.note].filter(Boolean).join("; ") || undefined;
        record({ job: id, order: index + k, name, counts, conclusion: r.conclusion, seconds: Math.round((Date.now() - t0) / 1000), failing, log, ...(note ? { note } : {}) });
        return r;
      } finally {
        give(runner);
      }
    }));
    if (outcomes.some((o) => o.conclusion === "infra")) infra.add(id);
    const folded = foldResults(outcomes.map((o): JobResult => (o.conclusion === "success" ? "success" : o.conclusion === "skipped" ? "skipped" : "failure")));
    state[id] = { result: folded, outputs: Object.assign({}, ...outcomes.map((o) => o.outputs)) };
    say(`${id}: ${folded}`);
  };

  // Start each job once everything it needs has a result; jobs whose needs are ready run side by side.
  const running = new Map<string, Promise<void>>();
  while (started.size < lane.size) {
    const ready = order.filter((id) => lane.has(id) && !started.has(id) && needsOf(workflow.jobs[id]!).every((n) => n in state));
    for (const id of ready) {
      started.add(id);
      running.set(id, runJob(id).finally(() => running.delete(id)));
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  await Promise.all(running.values());
  return infra;
}

/**
 * The cores one of a run's concurrent runners may use (systemd AllowedCPUs), as GitHub gives each job a runner of its
 * own: a test script sizes itself to nproc, and four jobs each sized to the whole host starve each other's deadline
 * and timeout tests. Undefined when there is no host to split. `cores` is the host's CPU count, or its physical cores
 * as groups of hyperthread siblings: a runner then gets whole cores, so a single-threaded job (tsc) shares its core
 * with nothing of another runner's (a 4-vCPU slice of separate cores took 228s for web's typecheck, 176s idle).
 */
export function runnerCpus(runner: number, parallel: number, cores: number | number[][]): string | undefined {
  const groups = typeof cores === "number" ? Array.from({ length: cores }, (_, i) => [i]) : cores;
  const flat = groups.flat().sort((a, b) => a - b);
  const per = Math.floor(flat.length / parallel);
  if (parallel <= 1 || per < 1) return undefined;
  const width = groups[0]?.length ?? 1;
  const whole = per % width === 0 && groups.every((g) => g.length === width) ? per / width : 0;
  const mine = whole ? groups.slice(runner * whole, (runner + 1) * whole).flat() : flat.slice(runner * per, runner * per + per);
  const sorted = [...mine].sort((a, b) => a - b);
  return sorted.every((c, i) => i === 0 || c === sorted[i - 1]! + 1) ? `${sorted[0]}-${sorted.at(-1)}` : sorted.join(",");
}

/** The host's physical cores, each as its hyperthread siblings' CPU ids (Linux sysfs); its CPU count elsewhere. */
let hostCores: number | number[][] | null = null;
export function physicalCores(): number | number[][] {
  if (hostCores) return hostCores;
  const n = os.availableParallelism();
  try {
    const seen = new Map<string, number[]>();
    for (let c = 0; c < n; c++) {
      const list = readFileSync(`/sys/devices/system/cpu/cpu${c}/topology/thread_siblings_list`, "utf-8").trim();
      const ids = list.split(",").flatMap((part) => { const [a, b] = part.split("-").map(Number); return b === undefined ? [a!] : Array.from({ length: b - a! + 1 }, (_, i) => a! + i); });
      seen.set(list, ids);
    }
    const groups = [...seen.values()].sort((a, b) => a[0]! - b[0]!);
    hostCores = groups.flat().length === n ? groups : n;
  } catch {
    hostCores = n;
  }
  return hostCores;
}

const SKIPPED_ACTIONS: Record<string, string> = {
  "actions/upload-artifact": "artifacts stay on the host (the log and kept files go with the verdict)",
  "actions/download-artifact": "artifacts stay on the host",
};

const CACHE_ACTIONS = new Set(["actions/cache", "actions/cache/restore", "actions/cache/save"]);
const stores = new Map<string, CacheStore>();
const storeFor = (spec: string) => stores.get(spec) ?? stores.set(spec, cacheStore(spec)).get(spec)!;

/** The mirror hash of a ci.yml job: its YAML, keys sorted, as JSON, sha256, 12 hex (Union's MIRRORED_JOBS rule). */
/** A hand-written job's steps as this commit runs them: one standing in for a ci.yml step (`ci`) only while the job still has that step. */
export function mirroredSteps<S extends { ci?: string }>(steps: S[], job: { steps?: Array<{ name?: unknown }> }): { kept: S[]; dropped: S[] } {
  const names = new Set((job.steps ?? []).map((s) => String(s.name ?? "")));
  const kept: S[] = [];
  const dropped: S[] = [];
  for (const s of steps) (s.ci === undefined || names.has(s.ci) ? kept : dropped).push(s);
  return { kept, dropped };
}

export const jobHash = (job: unknown) => createHash("sha256").update(canonicalJson(job)).digest("hex").slice(0, 12);

/** One matrix runner of a job: its checkout, its steps in order, its outputs. */
async function runRunner(input: RunInput, workflow: Workflow, id: string, job: WorkflowJob, matrix: Matrix, k: number, runner: number, mctx: ExprContext, dir: string, log: JobLog, t0: number): Promise<RunnerResult> {
  const { executor: ex, config, masker } = input;
  const c = config.jobs[id] ?? {};
  const co = await checkout(ex, input, dir);
  if (!("root" in co)) throw new Infra("refused" in co ? co.refused : "merge conflicts");
  const root = co.root;
  const temp = path.join(dir, "_temp");
  const files = path.join(dir, "_runner");
  ex.mkdirs([temp, files]);
  const deadline = t0 + (Number(resolveValue(job["timeout-minutes"], mctx)) || 360) * 60_000;
  const notes: string[] = [];

  // What this job gets: its granted secrets (and GitHub App tokens minted for it), else ci.toml's placeholders.
  const granted: Record<string, string> = {};
  for (const name of jobSecrets(config, id)) {
    const s = config.secrets[name]!;
    if (s.github_app) {
      const key = input.secrets[s.github_app.key_secret];
      if (!key) throw new Infra(`the GitHub App key ${s.github_app.key_secret} is not on this host`);
      granted[name] = await mintAppToken(s.github_app, Buffer.from(key, "base64").toString("utf-8"));
      masker.add(`${name}_${id}_${k}`, granted[name]);
    } else if (input.secrets[name] !== undefined) granted[name] = input.secrets[name]!;
    else throw new Infra(`secret ${name} is not on this host (${s.vault ? `vault ${s.vault}` : config.host.env_file})`);
  }
  const secretsCtx = { ...(c.placeholders ?? {}), ...granted };
  const services: Record<string, string> = {};
  for (const svc of c.services ?? []) {
    const s = config.services[svc]!;
    if (!ex.postgres) throw new Infra(`service ${svc} needs a CI host (Postgres is provided by the slot executor)`);
    services[s.env] = ex.postgres(s.port, `ci_${input.id.replace(/-/g, "_")}_${k}`);
    masker.add(`${svc}_${id}_${k}`, services[s.env]!);
  }

  const runnerOsName = input.lane === "darwin" ? "macOS" : "Linux";
  let pathPrefix: string[] = [];
  let envAcc: Record<string, string> = {};
  const steps: Record<string, StepRecord> = {};
  const status = { failed: false, cancelled: false };
  const ctxNow = (extra: Partial<ExprContext> = {}): ExprContext => ({
    ...mctx,
    // github.token is the job's GITHUB_TOKEN when ci.toml grants it one (a GitHub App token), else empty.
    github: { ...(mctx.github as object), run_id: c.run_id ? githubRunId(input.id) : "", workspace: root, job: id, token: granted.GITHUB_TOKEN ?? "" },
    env: { ...envAcc },
    secrets: secretsCtx,
    steps,
    runner: { os: runnerOsName, arch: "X64", temp, tool_cache: path.join(ex.home, "_tool"), name: input.host },
    job: { status: status.failed ? "failure" : "success", services: {} },
    status: { ...status },
    ...extra,
  });
  const resolveEnv = (env: Record<string, unknown> | undefined, ctx: ExprContext) =>
    Object.fromEntries(Object.entries(env ?? {}).map(([kk, v]) => [kk, String(resolveValue(v, ctx) ?? "")]));
  envAcc = { ...resolveEnv(workflow.env, ctxNow()), };
  envAcc = { ...envAcc, ...resolveEnv(job.env, ctxNow()), ...(c.env ?? {}), ...services };

  const runnerEnv = (): Record<string, string> => ({
    PATH: [...pathPrefix, ex.basePath()].join(":"),
    HOME: ex.home,
    USER: ex.user,
    // The identity git works out on GitHub's runner (its hostname has a domain); a slot's namespace cannot resolve the
    // host's, so git would refuse to commit with no user.email.
    ...(input.executor.sandboxed ? { EMAIL: `${ex.user}@${input.host}.ci.internal` } : {}),
    LANG: "C.UTF-8",
    TMPDIR: input.executor.sandboxed ? "/tmp" : temp,
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: input.repository,
    GITHUB_REPOSITORY_OWNER: input.repository.split("/")[0]!,
    GITHUB_SHA: co.headSha,
    GITHUB_REF: String((mctx.github as any).ref),
    GITHUB_REF_NAME: String((mctx.github as any).ref_name),
    GITHUB_EVENT_NAME: input.event,
    GITHUB_WORKSPACE: root,
    GITHUB_JOB: id,
    GITHUB_SERVER_URL: "https://github.com",
    ...(input.event === "pull_request" ? { GITHUB_BASE_REF: config.branch, GITHUB_HEAD_REF: input.headRef ?? "" } : {}),
    ...(c.run_id ? { GITHUB_RUN_ID: githubRunId(input.id) } : {}),
    RUNNER_OS: runnerOsName,
    RUNNER_ARCH: "X64",
    RUNNER_TEMP: temp,
    CASTCI_SLOT: String(ex.slot),
    CASTCI_RUNNER: String(runner),
    // Each concurrent runner gets its own hundred ports (the run's runners share one network namespace), for a test
    // script that scans up from a base.
    CASTCI_PORT_BASE: String(4901 + 100 * (ex.slot * input.config.parallel_jobs + runner)),
  });

  /** Post steps (the combined actions/cache's save), run after the job's steps when they all succeeded, last first. */
  const posts: Array<{ title: string; run: () => Promise<void> }> = [];
  const bases: Record<CachePath["base"], string> = { T: temp, W: root, H: ex.home };
  const seconds = (t: number) => `${((Date.now() - t) / 1000).toFixed(1)}s`;

  /** actions/cache, /restore and /save. A store that fails is a warning, as on GitHub: a cache only saves time. */
  const runCache = async (uses: string, name: string, w: Record<string, unknown>): Promise<{ ok: boolean; outputs: Record<string, string> }> => {
    const key = String(w.key ?? "");
    const paths = cachePaths(String(w.path ?? ""), bases);
    if (!key || "problem" in paths) {
      log.line(`##[warning]${uses}: ${!key ? "no key" : (paths as { problem: string }).problem}; nothing cached`);
      return { ok: true, outputs: { "cache-hit": "false" } };
    }
    if (!input.cache) {
      log.line(`##[notice]${uses}: this host has no cache store; nothing cached`);
      return { ok: true, outputs: { "cache-hit": "false", "cache-primary-key": key } };
    }
    const store = storeFor(input.cache);
    const version = cacheVersion(paths, input.lane);
    const scratch = mkdtempSync(path.join(os.tmpdir(), "castci-cache-"));
    const file = path.join(scratch, "entry.tar.zst");
    try {
      if (name === "actions/cache/save") return { ok: true, outputs: await save(store, version, key, paths, file) };
      const restoreKeys = String(w["restore-keys"] ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      const t = Date.now();
      const pick = pickEntry(await store.list(`${input.repository}/${version}/`), key, restoreKeys);
      if (!pick) {
        log.line(`Cache not found for input keys: ${[key, ...restoreKeys].join(", ")} (${store.label}, ${seconds(t)})`);
        if (name === "actions/cache") posts.push({ title: `Post ${uses}`, run: () => saveFresh(store, version, key, paths) });
        if (truthy(w["fail-on-cache-miss"] ?? false)) { log.line(`##[error]Failed to restore cache entry. Exiting as fail-on-cache-miss is set. Input key: ${key}`); return { ok: false, outputs: {} }; }
        return { ok: true, outputs: { "cache-hit": "false", "cache-primary-key": key } };
      }
      const outputs = { "cache-hit": String(pick.exact), "cache-primary-key": key, "cache-matched-key": pick.key };
      if (truthy(w["lookup-only"] ?? false)) { log.line(`Cache found and can be restored from key: ${pick.key}`); return { ok: true, outputs }; }
      await store.get(pick.entry.name, file);
      const fetched = seconds(t);
      const list = ex.asUser(listArgv(), { stdin: file });
      if (list.code !== 0) throw new Error(`the entry for ${pick.key} is not a zstd tar: ${list.err.slice(-200)}`);
      for (const argv of unpackArgvs(paths, bases, list.out.split("\n"))) {
        const r = ex.asUser(argv, { stdin: file });
        if (r.code !== 0) throw new Error(`unpacking ${pick.key}: ${r.err.slice(-300)}`);
      }
      log.line(`Cache restored from key: ${pick.key} (${formatBytes(pick.entry.size)}, ${store.label}: fetched in ${fetched}, unpacked in ${seconds(t)})`);
      if (name === "actions/cache" && !pick.exact) posts.push({ title: `Post ${uses}`, run: () => saveFresh(store, version, key, paths) });
      return { ok: true, outputs };
    } catch (err) {
      log.line(`##[warning]${uses}: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: true, outputs: { "cache-hit": "false", "cache-primary-key": key } };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  const saveFresh = async (store: CacheStore, version: string, key: string, paths: CachePath[]) => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "castci-cache-"));
    try { await save(store, version, key, paths, path.join(scratch, "entry.tar.zst")); } catch (err) {
      log.line(`##[warning]actions/cache: ${err instanceof Error ? err.message : String(err)}`);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  };
  /** A save: never from a pull request run, never over an entry that exists, only the paths that exist. */
  const save = async (store: CacheStore, version: string, key: string, paths: CachePath[], file: string): Promise<Record<string, string>> => {
    if (input.event !== "push") { log.line("##[notice]A pull request run reads the cache and never writes it; not saved"); return {}; }
    const t = Date.now();
    const name = entryName(input.repository, version, key);
    if ((await store.list(name)).some((e) => e.name === name)) { log.line(`Cache already exists for key: ${key}; not saved`); return {}; }
    const abs = (p: CachePath) => path.join(bases[p.base], p.rel);
    const there = new Set(ex.asUser(["sh", "-c", 'for p; do [ -e "$p" ] && printf "%s\\n" "$p"; done; true', "_", ...paths.map(abs)]).out.split("\n"));
    const present = paths.filter((p) => there.has(abs(p)));
    if (!present.length) { log.line("##[warning]Path Validation Error: Path(s) specified in the action for caching do(es) not exist, hence no cache is being saved."); return {}; }
    const packed = ex.asUser(packArgv(present, bases), { stdout: file });
    if (packed.code !== 0) throw new Error(`packing ${key}: ${packed.err.slice(-300)}`);
    const size = statSync(file).size;
    await store.put(name, file);
    log.line(`Cache saved with key: ${key} (${formatBytes(size)}, ${store.label}, ${seconds(t)})`);
    return {};
  };

  let seq = 0;
  /** One `run:` step: its script as GitHub's bash runs it, GITHUB_OUTPUT/ENV/PATH read back as the run user. */
  const runScript = async (title: string, script: string, o: { cwd: string; env: Record<string, string>; shell?: string; timeoutMin?: number }): Promise<{ code: number; timedOut: boolean; outputs: Record<string, string> }> => {
    const n = ++seq;
    const outFile = path.join(files, `output-${n}`);
    const envFile = path.join(files, `env-${n}`);
    const pathFile = path.join(files, `path-${n}`);
    const shell = o.shell ?? "bash";
    if (shell !== "bash" && shell !== "sh") throw new Infra(`step "${title}" uses shell ${shell}, which this runner does not run`);
    const keepDir = path.join(dir, "_keep");
    const keep = c.keep?.length ? `\n__rc=$?; mkdir -p ${JSON.stringify(keepDir)}; for __f in ${c.keep.join(" ")}; do [ -f "$__f" ] && cp -- "$__f" ${JSON.stringify(keepDir)}/; done; exit $__rc` : "";
    // With files to keep, the script runs in a subshell under the same -e/pipefail, and the copy runs whatever it did.
    const body = keep ? `set +e\n( set -e${shell === "bash" ? " -o pipefail" : ""}\n${script}\n)${keep}` : script;
    log.line(`##[group]Run ${title}`);
    log.line(script.trimEnd().split("\n").map((l) => `  ${l}`).join("\n"));
    log.line("##[endgroup]");
    const step = await ex.runStep({
      key: `${id}-${k}`,
      script: body,
      shell,
      cwd: o.cwd,
      env: { ...runnerEnv(), ...envAcc, ...o.env, GITHUB_OUTPUT: outFile, GITHUB_ENV: envFile, GITHUB_PATH: pathFile, GITHUB_STEP_SUMMARY: path.join(files, `summary-${n}`) },
      deadline: o.timeoutMin ? Math.min(deadline, Date.now() + o.timeoutMin * 60_000) : deadline,
      cpus: runnerCpus(runner, input.config.parallel_jobs, physicalCores()),
      onLine: (l) => log.line(l),
    });
    if (step.timedOut) log.line("##[error]The job running on this runner has exceeded the maximum execution time.");
    if (step.code !== 0) log.line(`##[error]Process completed with exit code ${step.code}.`);
    const outputs = parseCommandFile(ex.readRunFile(outFile, 1024 * 1024) ?? "");
    Object.assign(envAcc, parseCommandFile(ex.readRunFile(envFile, 1024 * 1024) ?? ""));
    const added = (ex.readRunFile(pathFile, 64 * 1024) ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"));
    if (added.length) pathPrefix = [...added.reverse(), ...pathPrefix];
    return { ...step, outputs };
  };

  /** A `uses:` step: an action this runner knows, a local composite, or ci.toml's word on it. */
  const runUses = async (step: WorkflowStep, ctx: ExprContext, depth: number): Promise<{ ok: boolean; outputs: Record<string, string>; timedOut?: boolean }> => {
    const uses = String(step.uses);
    const name = uses.split("@")[0]!;
    // Before its inputs are read: a skipped action's `with` may hold what this reader does not evaluate (hashFiles).
    if (CACHE_ACTIONS.has(name)) {
      let w: Record<string, unknown>;
      try {
        w = Object.fromEntries(Object.entries(step.with ?? {}).map(([kk, v]) => [kk, resolveValue(v, ctx)]));
      } catch (err) {
        // A key this reader cannot evaluate (hashFiles) costs the cache, never the job.
        log.line(`##[warning]${uses}: ${err instanceof Error ? err.message : String(err)}; nothing cached`);
        return { ok: true, outputs: { "cache-hit": "false" } };
      }
      return runCache(uses, name, w);
    }
    if (SKIPPED_ACTIONS[name]) { log.line(`##[notice]${uses}: left out (${SKIPPED_ACTIONS[name]})`); return { ok: true, outputs: {} }; }
    if (config.uses[name]?.skip) { log.line(`##[notice]${uses}: left out (${config.uses[name]!.skip})`); return { ok: true, outputs: {} }; }
    const withArgs = Object.fromEntries(Object.entries(step.with ?? {}).map(([kk, v]) => [kk, resolveValue(v, ctx)]));
    if (name === "actions/checkout") {
      // The runner made the checkout; a `ref:` moves it, as GitHub's checkout of that ref would.
      const ref = withArgs.ref ? String(withArgs.ref) : "";
      if (ref && withArgs.path === undefined) {
        const co = ex.git(["checkout", "-q", "--detach", ref], root);
        if (co.code !== 0) { log.line(`##[error]checkout ${ref}: ${co.err}`); return { ok: false, outputs: {} }; }
        log.line(`checked out ${ref}`);
      } else if (withArgs.path !== undefined || withArgs.repository !== undefined) {
        throw new Infra(`${uses} with path or repository: this runner checks out the commit's own repository at its root only`);
      }
      // A dispatched workflow (a release) and any job granted a GITHUB_TOKEN get the origin GitHub's checkout leaves:
      // the repository on GitHub, and with a token, the token in an http header of this checkout's own config
      // (persist-credentials), so `git fetch`, `ls-remote` and `push` see GitHub's main and tags and push as the
      // token's app. CI's push and pull_request runs keep the host's mirror as origin (they never push).
      // An unsandboxed run (a person trying a workflow against their own checkout) keeps that checkout as origin.
      if ((input.event === "workflow_dispatch" && input.executor.sandboxed) || granted.GITHUB_TOKEN) {
        const remote = `https://github.com/${input.repository}.git`;
        const r = ex.git(["remote", "set-url", "origin", remote], root);
        if (r.code !== 0) throw new Infra(`checkout's origin: ${r.err}`);
        const persist = String(withArgs["persist-credentials"] ?? "true") !== "false";
        if (granted.GITHUB_TOKEN && persist) {
          const basic = Buffer.from(`x-access-token:${granted.GITHUB_TOKEN}`).toString("base64");
          masker.add(`${id}_${k}_checkout_header`, basic);
          const h = ex.git(["config", "--local", "http.https://github.com/.extraheader", `AUTHORIZATION: basic ${basic}`], root);
          if (h.code !== 0) throw new Infra(`checkout's credentials: ${h.err}`);
        }
        log.line(`origin is ${remote}${granted.GITHUB_TOKEN && persist ? " (the job's GitHub token)" : ""}`);
      }
      return { ok: true, outputs: {} };
    }
    if (name === "oven-sh/setup-bun") {
      const v = String(withArgs["bun-version"] ?? "latest");
      if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Infra(`setup-bun asks for bun ${v}; this runner pins exact versions`);
      pathPrefix = [ex.ownCopy(ex.bunBin(v), path.join(dir, "_tool", "bun", v, "bin")), ...pathPrefix];
      log.line(`bun ${v}`);
      return { ok: true, outputs: { "bun-version": v } };
    }
    if (name === "actions/setup-node") {
      const v = String(withArgs["node-version"] ?? "");
      const major = /^(\d+)/.exec(v)?.[1];
      if (!major) throw new Infra(`setup-node asks for node "${v}"; this runner needs a major version`);
      pathPrefix = [ex.nodeBin(major), ...pathPrefix];
      return { ok: true, outputs: {} };
    }
    if (uses.startsWith("./")) {
      if (depth > 5) throw new Infra(`composite actions nest deeper than 5 at ${uses}`);
      const base = path.join(root, uses);
      const text = ex.readRunFile(path.join(base, "action.yml"), 256 * 1024) ?? ex.readRunFile(path.join(base, "action.yaml"), 256 * 1024);
      if (text === null) throw new Infra(`${uses} has no action.yml`);
      const action = Bun.YAML.parse(text) as { inputs?: Record<string, { default?: unknown }>; runs?: { using?: string; steps?: WorkflowStep[] } };
      if (action.runs?.using !== "composite") throw new Infra(`${uses} is a ${action.runs?.using ?? "?"} action; this runner runs composite ones`);
      const inputs = Object.fromEntries(Object.entries(action.inputs ?? {}).map(([kk, d]) => [kk, String(withArgs[kk] ?? resolveValue(d?.default ?? "", ctx) ?? "")]));
      const inner: Record<string, StepRecord> = {};
      for (const s of action.runs.steps ?? []) {
        const sctx = { ...ctx, inputs, steps: inner };
        if (!condition(s.if, sctx)) continue;
        const r = await runOne(s, sctx, depth + 1, base);
        if (s.id) inner[s.id] = { outputs: r.outputs, outcome: r.ok ? "success" : "failure", conclusion: r.ok ? "success" : "failure" };
        if (!r.ok) return { ok: false, outputs: {}, timedOut: r.timedOut };
      }
      return { ok: true, outputs: {} };
    }
    const known = config.uses[name];
    if (known?.run) {
      const r = await runScript(`${uses} (ci.toml)`, interpolate(known.run, ctx), { cwd: root, env: Object.fromEntries(Object.entries(withArgs).map(([kk, v]) => [`INPUT_${kk.toUpperCase().replace(/-/g, "_")}`, String(v ?? "")])) });
      return { ok: r.code === 0, outputs: r.outputs, timedOut: r.timedOut };
    }
    throw new Infra(`${uses} is an action this runner does not run; say how in ci.toml [uses."${name}"]`);
  };

  const runOne = async (step: WorkflowStep, ctx: ExprContext, depth: number, actionDir?: string): Promise<{ ok: boolean; outputs: Record<string, string>; timedOut?: boolean }> => {
    if (step.uses) return runUses(step, ctx, depth);
    if (typeof step.run !== "string") return { ok: true, outputs: {} };
    const title = step.name ? interpolate(String(step.name), ctx) : step.run.split("\n")[0]!;
    // A job's defaults, then the workflow's, apply to its own run steps (never to a composite action's).
    const defaults = depth === 0 ? { ...((workflow as any).defaults?.run ?? {}), ...(job.defaults?.run ?? {}) } : {};
    const wd = step["working-directory"] ?? defaults["working-directory"];
    const r = await runScript(title, interpolate(step.run, ctx), {
      cwd: wd ? path.join(root, interpolate(String(wd), ctx)) : root,
      env: { ...resolveEnv(step.env, ctx), ...(actionDir ? { GITHUB_ACTION_PATH: actionDir } : {}) },
      shell: step.shell ?? defaults.shell,
      timeoutMin: Number(resolveValue(step["timeout-minutes"], ctx)) || undefined,
    });
    return { ok: r.code === 0, outputs: r.outputs, timedOut: r.timedOut };
  };

  // The steps: ci.toml's hand-mirrored list (flagged when ci.yml's definition moved), else ci.yml's own.
  let list: WorkflowStep[] = job.steps ?? [];
  if (c.steps) {
    const have = jobHash(job);
    const accepted = [c.mirrors ?? []].flat();
    if (!accepted.includes(have)) {
      const drift = `ci.yml's ${id} changed since ci.toml's steps were written (${accepted.join(", ")}..${have}): runner may be stale`;
      log.line(`##[warning]${drift}`);
      notes.push(drift);
    }
    const { kept, dropped } = mirroredSteps(c.steps, job);
    for (const s of dropped) log.line(`##[notice]${s.name}: left out (ci.yml's ${id} no longer has the step "${s.ci}")`);
    // A hand-written job gets its granted secrets as environment, as Union's runner gave them.
    list = kept.map(({ ci: _ci, ...s }) => ({ ...s, env: { ...granted, ...(s.env ?? {}) } }));
  }
  const skipSteps = { ...config.skip_steps, ...(c.skip_steps ?? {}) };
  let failedNote: string | undefined;
  for (const step of list) {
    const name = String(step.name ?? step.uses ?? step.run?.split("\n")[0] ?? "");
    if (skipSteps[name]) {
      log.line(`##[notice]${name}: left out (${skipSteps[name]})`);
      if (step.id) steps[step.id] = { outputs: {}, outcome: "skipped", conclusion: "skipped" };
      continue;
    }
    const ctx = ctxNow();
    let runs: boolean;
    try {
      runs = condition(step.if, ctx);
    } catch (err) {
      throw new Infra(`step "${name}": if: ${err instanceof ExprError ? err.message : String(err)}`);
    }
    if (!runs) {
      if (step.id) steps[step.id] = { outputs: {}, outcome: "skipped", conclusion: "skipped" };
      continue;
    }
    if (Date.now() > deadline) { failedNote ??= "timed out (ci.yml's limit)"; status.failed = true; break; }
    let r: { ok: boolean; outputs: Record<string, string>; timedOut?: boolean };
    try {
      r = await runOne(step, ctx, 0);
    } catch (err) {
      if (err instanceof ExprError) throw new Infra(`step "${name}": ${err.message}`);
      throw err;
    }
    const continueOnError = truthy(resolveValue(step["continue-on-error"] ?? false, ctx));
    if (step.id) steps[step.id] = { outputs: r.outputs, outcome: r.ok ? "success" : "failure", conclusion: r.ok || continueOnError ? "success" : "failure" };
    if (!r.ok && !continueOnError) {
      status.failed = true;
      failedNote ??= r.timedOut ? `timed out in: ${name}` : `${name}: failed`;
    }
  }

  if (!status.failed) {
    for (const p of posts.reverse()) {
      log.line(`##[group]${p.title}`);
      await p.run();
      log.line("##[endgroup]");
    }
  }

  // Files the job's steps kept (ci.toml keep), read as the run user, masked, gzipped beside the log.
  if (c.keep?.length) {
    const keepDir = path.join(dir, "_keep");
    const dest = path.join(input.out, "jobs", `${runnerName(id, matrix, !!job.strategy?.matrix)}-kept`);
    for (const f of ex.listRunFiles(keepDir, "*")) {
      const text = ex.readRunFile(path.join(keepDir, f), 20 * 1024 * 1024);
      if (text === null) continue;
      mkdirSync(dest, { recursive: true });
      writeFileSync(path.join(dest, `${f}.gz`), gzipSync(masker.apply(text)));
    }
  }

  const outputs: Record<string, string> = {};
  for (const [kk, v] of Object.entries(job.outputs ?? {})) outputs[kk] = String(resolveValue(v, ctxNow()) ?? "");
  const note = [...notes, failedNote].filter(Boolean).join("; ") || undefined;
  return { conclusion: status.failed ? "failure" : "success", outputs, ...(note ? { note } : {}) };
}

/** A GITHUB_RUN_ID for the run: its id's launch time (base 36 ms, `<sha12>-<time>`) in decimal, numeric like GitHub's. */
export const githubRunId = (id: string) => String(parseInt(id.split("-").pop()!, 36));
