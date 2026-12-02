// The pure rules a CI run follows, which run.ts applies as it drives the run: a runner's verdict name, the command files steps write,
// the run's conclusion, GitHub's job id rule, the cores each concurrent runner gets, a hand-mirrored job's steps and
// hash, and the stable GITHUB_RUN_ID.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import { canonicalJson } from "@codecast/shared/contracts/ciConfig";
import type { RunnerVerdictJob } from "@codecast/shared/contracts/ciVerdict";
import type { Matrix } from "@codecast/shared/contracts/ciWorkflow";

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

/** GitHub's own rule for a job id. A job id names its log file, which the runner writes outside the sandbox. */
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
export function badJobIds(jobIds: string[]): string[] {
  return jobIds.filter((id) => !JOB_ID.test(id));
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

/** A hand-written job's steps as this commit runs them: one standing in for a ci.yml step (`ci`) only while the job still has that step. */
export function mirroredSteps<S extends { ci?: string }>(steps: S[], job: { steps?: Array<{ name?: unknown }> }): { kept: S[]; dropped: S[] } {
  const names = new Set((job.steps ?? []).map((s) => String(s.name ?? "")));
  const kept: S[] = [];
  const dropped: S[] = [];
  for (const s of steps) (s.ci === undefined || names.has(s.ci) ? kept : dropped).push(s);
  return { kept, dropped };
}

/** The mirror hash of a ci.yml job: its YAML, keys sorted, as JSON, sha256, 12 hex (Union's MIRRORED_JOBS rule). */
export const jobHash = (job: unknown) => createHash("sha256").update(canonicalJson(job)).digest("hex").slice(0, 12);

export const githubRunId = (id: string) => String(parseInt(id.split("-").pop()!, 36));
