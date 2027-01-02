// The verdict our own CI runner leaves for one commit (ct-102083): `verdict.json` plus `jobs/<job>.log` in one
// directory, written by Union's runner and read by `cast ci record`. Version 1; a change to it is agreed with the
// runner's side first.

import { FAILED_AGAIN, type CiFailure } from "./ciFailures";

export type RunnerJobConclusion = "success" | "failure" | "skipped" | "infra";

export interface RunnerVerdictJob {
  name: string;
  /** Whether the job decides the run's conclusion (prompt-guard and build-image do not, on main). */
  counts: boolean;
  conclusion: RunnerJobConclusion;
  seconds: number;
  failing: CiFailure[];
  /** The job's log, relative to verdict.json's directory. */
  log?: string;
  note?: string;
}

export interface RunnerVerdict {
  version: 1;
  repository: string;
  sha: string;
  name: string;
  kind: "main" | "landing";
  host: string;
  run_id: string;
  started_at: number;
  finished_at?: number;
  status: "in_progress" | "completed";
  conclusion?: "success" | "failure" | "infra";
  /**
   * A landing run's: whether the runner config it ran under (ci.toml at its base, the trusted tree) is the one at its
   * sha. Main takes a landing run's verdict as its own only when it is (convex ciLeases.ts adoptLanding).
   */
  same_config?: boolean;
  jobs: RunnerVerdictJob[];
}

const JOB_CONCLUSIONS = new Set(["success", "failure", "skipped", "infra"]);
const nullableString = (x: unknown) => x === null || typeof x === "string";

/** The verdict a parsed verdict.json holds, or every way it breaks the contract. */
export function parseRunnerVerdict(raw: unknown): { verdict: RunnerVerdict } | { problems: string[] } {
  const v = raw as any;
  const problems: string[] = [];
  const need = (ok: boolean, what: string) => { if (!ok) problems.push(what); };
  if (!v || typeof v !== "object") return { problems: ["verdict.json is not an object"] };
  need(v.version === 1, "version must be 1");
  need(typeof v.repository === "string" && /^[^/\s]+\/[^/\s]+$/.test(v.repository), "repository must be owner/name");
  need(typeof v.sha === "string" && /^[0-9a-f]{40}$/i.test(v.sha), "sha must be 40 hex characters");
  for (const k of ["name", "host", "run_id"]) need(typeof v[k] === "string" && v[k].length > 0, `${k} must be a non-empty string`);
  need(v.kind === "main" || v.kind === "landing", "kind must be main or landing");
  need(Number.isFinite(v.started_at), "started_at must be a number (ms)");
  need(v.finished_at === undefined || v.finished_at === null || Number.isFinite(v.finished_at), "finished_at must be a number (ms)");
  need(v.status === "in_progress" || v.status === "completed", "status must be in_progress or completed");
  need(v.status !== "completed" || ["success", "failure", "infra"].includes(v.conclusion), "a completed verdict needs conclusion success, failure or infra");
  need(v.same_config === undefined || typeof v.same_config === "boolean", "same_config must be true or false");
  need(Array.isArray(v.jobs), "jobs must be an array");
  for (const [i, j] of (Array.isArray(v.jobs) ? v.jobs : []).entries()) {
    const at = `jobs[${i}]`;
    need(typeof j?.name === "string" && /^[\w.-]+$/.test(j.name), `${at}.name must be a job name`);
    need(typeof j?.counts === "boolean", `${at}.counts must be true or false`);
    need(JOB_CONCLUSIONS.has(j?.conclusion), `${at}.conclusion must be success, failure, skipped or infra`);
    need(Number.isFinite(j?.seconds), `${at}.seconds must be a number`);
    need(j?.log === undefined || (typeof j.log === "string" && !j.log.split("/").includes("..")), `${at}.log must be a path inside the verdict's directory`);
    need(j?.note === undefined || typeof j.note === "string", `${at}.note must be a string`);
    const failing = j?.failing ?? [];
    need(Array.isArray(failing), `${at}.failing must be an array`);
    for (const [k, f] of (Array.isArray(failing) ? failing : []).entries()) {
      const ok = f && typeof f.job === "string" && nullableString(f.test) && nullableString(f.assertion) && nullableString(f.file)
        && (f.line === null || Number.isFinite(f.line)) && typeof f.excerpt === "string";
      need(!!ok, `${at}.failing[${k}] must be a CiFailure`);
    }
  }
  if (problems.length) return { problems };
  const jobs: RunnerVerdictJob[] = v.jobs.map((j: any) => ({
    name: j.name, counts: j.counts, conclusion: j.conclusion, seconds: j.seconds,
    failing: (j.failing ?? []).map((f: any) => ({ job: f.job, test: f.test, assertion: f.assertion, file: f.file, line: f.line, excerpt: f.excerpt })),
    ...(j.log ? { log: j.log } : {}), ...(j.note ? { note: j.note } : {}),
  }));
  return {
    verdict: {
      version: 1, repository: v.repository, sha: v.sha.toLowerCase(), name: v.name, kind: v.kind, host: v.host, run_id: v.run_id,
      started_at: v.started_at, ...(Number.isFinite(v.finished_at) ? { finished_at: v.finished_at } : {}),
      status: v.status, ...(v.conclusion ? { conclusion: v.conclusion } : {}), ...(typeof v.same_config === "boolean" ? { same_config: v.same_config } : {}), jobs,
    },
  };
}

/** The most a stored verdict's jobs may weigh as JSON: a Convex document holds 1 MiB, log ids and the row's own fields included. */
export const VERDICT_JOBS_BYTES = 700_000;
const bytesOf = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;

// A cut never leaves half a character (a lone surrogate), which the store refuses.
const head = (t: string, n: number) => (t.length > n ? `${t.slice(0, n).replace(/[\ud800-\udbff]$/, "")}…` : t);
const tail = (t: string, n: number) => (t.length > n ? t.slice(t.length - n).replace(/^[\udc00-\udfff]/, "") : t);

/** A job's note cut to `n`, still saying that a test failed twice when it did: a landing reads that to end at one red run (landingCi.ts). */
function headNote(note: string, n: number): string {
  const at = note.indexOf(FAILED_AGAIN);
  return at < 0 ? head(note, n) : [head(note.slice(0, at).replace(/; $/, ""), n), head(note.slice(at), FAILED_AGAIN.length + n)].filter((t) => t && t !== "…").join("; ");
}

/**
 * A verdict's jobs cut to what its row can hold. A red run whose failures were too long to store was taken for a broken
 * host and run again until its attempts ran out, so its landing never heard it was red (six commits on 2027-01-02).
 * Texts go first, longest cut first, then the failures past the first few of each job, which its note counts; the last
 * cut leaves each job's outcome, how many failed and whether a test failed twice.
 */
export function fitJobs<J extends Pick<RunnerVerdictJob, "failing" | "note">>(jobs: J[], max = VERDICT_JOBS_BYTES): J[] {
  const cut = (chars: number, keep: number): J[] => jobs.map((j) => {
    const dropped = j.failing.length - keep;
    const note = [headNote(j.note ?? "", chars), dropped > 0 ? `${dropped} ${keep ? "more " : ""}failures are in the log` : ""].filter(Boolean).join("; ");
    return {
      ...j,
      failing: j.failing.slice(0, keep).map((f) => ({ ...f, test: f.test && head(f.test, chars), assertion: f.assertion && head(f.assertion, chars), file: f.file && head(f.file, chars), excerpt: tail(f.excerpt, chars) })),
      ...(note ? { note } : {}),
    };
  });
  let fitted = jobs;
  for (const [chars, keep] of [[4000, Infinity], [1000, Infinity], [300, Infinity], [300, 20], [300, 3], [300, 1], [300, 0], [0, 0]] as const) {
    if (bytesOf(fitted) <= max) break;
    fitted = cut(chars, keep);
  }
  return fitted;
}

/** How much of a job's log codecast keeps: its tail, before gzip. */
export const RUNNER_LOG_TAIL_BYTES = 2 * 1024 * 1024;

/** The last `max` bytes of a log, cut at a line start, with a line saying how much went before. */
export function logTail(log: Uint8Array, max = RUNNER_LOG_TAIL_BYTES): Uint8Array {
  if (log.length <= max) return log;
  let from = log.length - max;
  const nl = log.indexOf(10, from);
  if (nl >= 0 && nl < log.length - 1) from = nl + 1;
  const head = new TextEncoder().encode(`[codecast kept the last ${log.length - from} of ${log.length} bytes]\n`);
  const out = new Uint8Array(head.length + log.length - from);
  out.set(head, 0);
  out.set(log.subarray(from), head.length);
  return out;
}
