// The live step of a deploy (docs/architecture/deploys.md DP13, `cast line deploy await-live`): wait until the target's
// reader records the deploy live, following the GitHub Actions run the deploy names. Split from lineDeploy.ts.
import { noRunnerNote, noRunnerTook, runnerTookAny } from "@codecast/shared/contracts/deploys";
import { FINALIZE_PUBLISHING, LIVE_NO_RUNNER } from "@codecast/shared/contracts/lineDeploy";
import { actionsRunOf, ghCli, type DeployRead } from "./lineDeploy.js";

/**
 * How long the live step waits for a deploy to be recorded live: from the step's start, or, for a deploy that names a
 * GitHub run, from that run's end (awaitLive). The Live station's timeout caps the whole wait.
 */
export const LIVE_WAIT_MS = 30 * 60_000;

/**
 * The longest the live step waits for a GitHub runner to take the deploy's run, and its limit when the target sets no
 * `deadline`: under the Live station's four hours, whose timeout would end the wait with no reason.
 */
export const LIVE_QUEUE_MAX_MS = 210 * 60_000;

/** A GitHub Actions run as the live step reads it: where it stands, how it ended, the workflow file it ran, its attempt. */
export type ActionsRunState = { status: string; conclusion: string | null; path: string; attempt?: number };
type RunRef = { repo: string; id: string };

function ghJson(path: string, jq: string): any {
  const r = ghCli(["api", path, "--jq", jq]);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

/** The run's state from GitHub's API, or null when `gh` cannot read it. */
function ghRunState(run: RunRef): ActionsRunState | null {
  const v = ghJson(`repos/${run.repo}/actions/runs/${run.id}`, "{status, conclusion, path, run_attempt}");
  return v && { status: String(v.status ?? ""), conclusion: v.conclusion ?? null, path: String(v.path ?? ""), attempt: v.run_attempt ?? 1 };
}

/** The jobs of one attempt of the run, as noRunnerTook reads them, or null when `gh` cannot read them. */
function ghRunJobs(run: RunRef, attempt: number): unknown {
  return ghJson(`repos/${run.repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`, "{total_count, jobs: [.jobs[] | {status, conclusion, runner_id, steps}]}");
}

/** A run not yet handed to a runner: GitHub has none free, or another run of its concurrency group is ahead of it. */
const RUN_QUEUED = new Set(["queued", "requested", "pending"]);
/** How many times a run's jobs are asked for: GitHub can end the run before it ends its jobs, and a read can fail. */
const JOBS_TRIES = 3;

/**
 * The live step of a target codecast reads from elsewhere: wait for the deploy to be recorded live (or failed), for
 * LIVE_WAIT_MS. A deploy that names a GitHub Actions run (its send printed one, or it is the target's `workflow`, DP11)
 * goes live only once that run built and published it, and a run can outlast that wait: dp-5577's was still in its eval
 * gate when Live gave up, dp-8070's was still queued for a Mac. So while the run is going Live waits on, and
 * LIVE_WAIT_MS counts from its end; a run that ends any way but success fails Live at once. A run no runner took tried
 * nothing, and exits LIVE_NO_RUNNER: one GitHub ended for want of a runner, or one still queued after `queueMs`. One
 * still queued then whose jobs GitHub will not show ends too, as a failure: they may have run. A run it cannot read, or one of another workflow than the target names, leaves the wait as it was.
 */
export async function awaitLive(opts: {
  deploy: string;
  read: DeployRead;
  /** The target's deploy workflow (`deploy.yml`), when it names one: only a run of it is followed. */
  workflow?: string;
  /** How long the run may wait for a runner (the target's `deadline`), at most LIVE_QUEUE_MAX_MS. */
  queueMs?: number;
  /** The run's state on GitHub (ghRunState); null when it cannot be read. */
  runState?: (run: RunRef) => Promise<ActionsRunState | null> | ActionsRunState | null;
  /** The jobs of the run's attempt (ghRunJobs); null when they cannot be read. */
  runJobs?: (run: RunRef, attempt: number) => unknown;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitMs?: number;
  log?: (l: string) => void;
}): Promise<number> {
  const log = opts.log ?? ((l) => console.log(l));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? LIVE_WAIT_MS;
  const queueMs = Math.min(opts.queueMs ?? LIVE_QUEUE_MAX_MS, LIVE_QUEUE_MAX_MS);
  let until = now() + waitMs;
  let ranUntil: number | null = null;
  let ranOf = "";
  let queuedAt: number | null = null;
  // A runner took one of its jobs, so a later job that queues is not a run that never got one.
  let taken = false;
  let jobsAsked = 0;
  let said = "";
  const say = (l: string) => { if (l !== said) { log(l); said = l; } };
  for (;;) {
    const d = await opts.read(opts.deploy);
    if (d?.status === "live") { log(`${opts.deploy} is live${d.sha ? ` at ${String(d.sha).slice(0, 10)}` : ""}${d.version ? ` (${d.version})` : ""}`); return 0; }
    // A newer deploy that went live carries this one's commit: what this one would have shipped is live.
    if (d?.status === "cancelled" && d.superseded_by) { log(`${opts.deploy} is carried by ${d.superseded_by}, which went live`); return 0; }
    if (d?.status === "failed" || d?.status === "cancelled") {
      log(`${opts.deploy} ${d.status}${d.note ? `: ${d.note}` : ""}`);
      return d.no_runner ? LIVE_NO_RUNNER : 1;
    }
    const run = actionsRunOf(d?.url);
    const state = run ? await (opts.runState ?? ghRunState)(run) : null;
    const file = state?.path.split("/").pop();
    if (run && state && (!opts.workflow || file === opts.workflow)) {
      const words = `${file} run ${run.id}`;
      const jobs = () => (opts.runJobs ?? ghRunJobs)(run, state.attempt ?? 1);
      if (state.status !== "completed") {
        until = now() + waitMs;
        ranUntil = until;
        ranOf = file!;
        if (!taken && RUN_QUEUED.has(state.status)) {
          queuedAt ??= now();
          say(`Waiting for a GitHub runner for ${words}`);
          if (now() - queuedAt >= queueMs) {
            const took = runnerTookAny(await jobs());
            if (took === null && ++jobsAsked < JOBS_TRIES) { await sleep(opts.pollMs ?? 20_000); continue; }
            if (took === false) {
              log(`${words} never got a GitHub runner in ${Math.round(queueMs / 60_000)} minutes, so nothing was tried: ${d.url}`);
              return LIVE_NO_RUNNER;
            }
            // Jobs nobody can read may have run, so this one is not called untried.
            if (took === null) {
              log(`${words} is still queued after ${Math.round(queueMs / 60_000)} minutes, and GitHub does not show whether any of its jobs ran: ${d.url}`);
              return 1;
            }
            taken = true;
            jobsAsked = 0;
          }
        } else {
          if (state.status === "in_progress") {
            if (queuedAt !== null && !taken) say(`A GitHub runner took ${words}`);
            taken = true;
          }
          queuedAt = null;
          say(`${words} is ${state.status.replace(/_/g, " ")}: Live waits until it ends`);
        }
      } else if (state.conclusion !== "success") {
        const unrun = state.conclusion === "failure" ? noRunnerTook(await jobs()) : false;
        if (unrun === null && ++jobsAsked < JOBS_TRIES) { await sleep(opts.pollMs ?? 20_000); continue; }
        if (unrun) { log(noRunnerNote(file!)); return LIVE_NO_RUNNER; }
        log(`${opts.deploy}: its ${file} run ended ${state.conclusion ?? "with no conclusion"}: ${d.url}`);
        return 1;
      } else say(`${words} succeeded; waiting for ${opts.deploy} to be recorded live`);
    } else if (run) {
      const why = state ? `Run ${run.id} is ${state.path}, not ${opts.workflow}` : `Could not read run ${run.id} on GitHub`;
      say(`${why}; Live waits ${Math.round(waitMs / 60_000)} minutes`);
    }
    if (now() >= until) break;
    await sleep(opts.pollMs ?? 20_000);
  }
  log(`${opts.deploy} was not recorded live within ${Math.round(waitMs / 60_000)} minutes${ranUntil === until ? ` of its ${ranOf} run ending` : ""}`);
  return 1;
}

/** Ask for the Linux half until the release before this one has published: one publishes at a time. */
export async function askFinalize(ask: () => Promise<string | { waiting: string }>, log: (line: string) => void, sleep = (ms: number) => Bun.sleep(ms)): Promise<string> {
  for (let said = ""; ; ) {
    const job = await ask();
    if (typeof job === "string") return job;
    if (said !== job.waiting) log(`Waiting for ${said = job.waiting}, the release before this one, to publish`);
    await sleep(5_000);
  }
}

/** Send ends before the station times out. A claimed publication can finish
 * under Live, where latest.json and the server's bounded wait decide the cut. */
export async function awaitFinalize(job: string, read: DeployRead, now = Date.now, sleep = (ms: number) => Bun.sleep(ms)): Promise<number> {
  for (;;) {
    const row = await read(job);
    if (row?.status === "live") return 0;
    if (!row?.finalize_deadline || (row.status !== "requested" && row.status !== "running")) return 1;
    const left = row.finalize_deadline - now();
    if (left <= 0) return row.publishing ? FINALIZE_PUBLISHING : 1;
    await sleep(Math.min(10_000, left));
  }
}
