// Deploys as objects (docs/architecture/deploys.md). A deploy is one version
// going live on one target (a surface like "backend", an environment like
// "production"): what went out, who or what started it, when, and what
// happened after. The line's deploy stage sends the shipped fixes waiting to
// go out together in one deploy; a deploy the team's own path records (a
// `cast ship mark`, a source's deploy item) is the same object. Pure types and
// rules here; the server, the CLI and the web all read them.
import { carryingDeploys, deployIsLive, type AttemptMerge, type DeployRow } from "./causeHistory";

export const DAY = 24 * 60 * 60 * 1000;

/** Short ids of deploys: `dp-N`, minted by counters.nextShortId. */
export const DEPLOY_SHORT_ID_PREFIX = "dp";
export const DEPLOY_SHORT_ID_RE = /^dp-\d+$/i;

/** The repository codecast's own CLI is released from: its GitHub releases, and the `cli` deploys that are its releases. */
export const CLI_RELEASE_REPOSITORY = "codecast-sh/codecast";

/** The document that names the published release of codecast's own CLI, which every machine updates from. */
export const CLI_RELEASE_LATEST_URL = "https://dl.codecast.sh/latest.json";

/**
 * requested: the line asked for it and no machine has started it yet.
 * running:   the team's deploy path is running it.
 * live:      a marker says the version runs on the target.
 * failed / cancelled: it ended without going live.
 */
export const DEPLOY_STATUSES = ["requested", "running", "live", "failed", "cancelled"] as const;
export type DeployStatus = (typeof DEPLOY_STATUSES)[number];

/**
 * The GitHub Actions run a url shows, as `<id>`, or `<id>/attempts/<n>` for a rerun: how a deploy names the run that
 * carries it, and how a run's url in a message finds its deploy. Null for any other url.
 */
export function actionsRunKey(url: string | null | undefined): string | null {
  const m = /github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?/i.exec(url ?? "");
  if (!m) return null;
  return m[2] && m[2] !== "1" ? `${m[1]}/attempts/${m[2]}` : m[1]!;
}

/**
 * Whether a failed run ended without a runner taking any of its jobs, from GitHub's list of them, or null when the list
 * does not say (none, a page of more, a job not yet ended). GitHub cancels a job no runner acquired: it has no runner
 * and no steps (runs 51067962018 and 51051309640, Dec 22). Only cancelled and skipped jobs count: a job that ended
 * `failure` with no runner was refused (a deployment approval denied), and sending that commit again would override it.
 */
export function noRunnerTook(answer: any): boolean | null {
  const jobs: any[] = Array.isArray(answer?.jobs) ? answer.jobs : [];
  if (!jobs.length || (answer.total_count ?? jobs.length) > jobs.length) return null;
  if (jobs.some((j) => j.status !== "completed" || !Array.isArray(j.steps))) return null;
  const idle = jobs.every((j) => !j.runner_id && !j.steps.length && (j.conclusion === "cancelled" || j.conclusion === "skipped"));
  return idle && jobs.some((j) => j.conclusion === "cancelled");
}

/** Whether a runner took any of a run's jobs so far, from GitHub's list of them, or null when it does not say
 *  (unread, a page of more). A run GitHub lists no jobs for has not started: it waits behind another in its group. */
export function runnerTookAny(answer: any): boolean | null {
  if (!Array.isArray(answer?.jobs)) return null;
  const jobs: any[] = answer.jobs;
  if (jobs.some((j) => j.runner_id || j.steps?.length)) return true;
  return (answer.total_count ?? jobs.length) > jobs.length ? null : false;
}

/** What a deploy says of its run when no runner took it (noRunnerTook). */
export const noRunnerNote = (run: string) => `GitHub had no runner free for ${run}: the run ended before any of its jobs started, so nothing was tried.`;

/**
 * What started it. `person`: someone pressed Deploy (the Line page, `cast
 * line deploy`). `role`, `schedule`, `count`: the line's own triggers
 * (`[line.deploy] trigger`). `outside`: the team's own deploy path, recorded
 * when its marker arrived (a deploy button elsewhere, a CI job, a laptop).
 */
export const DEPLOY_TRIGGERS = ["person", "role", "schedule", "count", "outside"] as const;
export type DeployTrigger = (typeof DEPLOY_TRIGGERS)[number];

// The `[line.deploy]` profile section lives in its own leaf, so a reader of
// the profile (the daemon) need not load the deploy history behind this file.
export { LINE_DEPLOY_DEFAULTS, LINE_DEPLOY_KEYS, LINE_DEPLOY_TRIGGERS, normalizeDeployTarget, type LineDeployProfile, type LineDeployTrigger } from "./lineDeploy";

/**
 * How a deploy is known to carry a fix. `sent`: the line's deploy stage sent
 * it, the fix was waiting when the deploy was asked for. `same commit` and
 * `deployed after the merge`: the rule a recorded deploy is read by
 * (causeHistory carryingDeploys).
 */
export type DeployCarriedHow = "sent" | "same commit" | "deployed after the merge";

/** One fix a deploy carried: the change, its problem when it has one, the run that built it, the card that shipped it, the merge. */
export type DeployCarry = {
  change_id?: string;
  task_id?: string;
  run_id?: string;
  decision_id?: string;
  merge_sha?: string;
  merged_at?: number;
  pr_url?: string;
  how: DeployCarriedHow;
};

export type DeployCommit = { sha: string; subject: string; author?: string; conversation_id?: string; task_ids?: string[] };

export type DeployStartedBy = { kind: "person" | "role" | "line" | "source" | "cli"; name: string; user_id?: string; role_id?: string };

/** A merge the waiting set and the carry rule read: a line run's recorded merge. */
export type DeployMerge = {
  run_id: string;
  change_id?: string;
  task_id?: string;
  /** The repository it landed in, when it is known: a deploy of another never carries it. */
  repository?: string;
  decision_id?: string;
  project_id?: string;
  sha: string;
  branch: string;
  into: string;
  at: number;
  pr_url?: string;
  /** The merge commit's place in main's order (commits.main_at), when the reader looked it up. */
  main_at?: number;
};

const asAttempt = (m: DeployMerge): AttemptMerge => ({
  sha: m.sha, branch: m.branch, into: m.into, at: m.at, prUrl: m.pr_url ?? null, repository: m.repository ?? null, mainAt: m.main_at ?? null,
});

/** The merges no live deploy has carried yet: what the deploy stage would send. Oldest first. */
export function waitingMerges(merges: ReadonlyArray<DeployMerge>, deploys: ReadonlyArray<DeployRow>): DeployMerge[] {
  return merges
    .filter((m) => carryingDeploys(asAttempt(m), deploys, m.run_id).length === 0)
    .sort((a, b) => a.at - b.at);
}

/**
 * The merges a recorded deploy carried, by the history's own rule: the deploy
 * is the first live one on its target whose code holds the merge.
 * `deploys` holds every deploy of the project (this one included).
 */
export function carriedBy(deploy: DeployRow, merges: ReadonlyArray<DeployMerge>, deploys: ReadonlyArray<DeployRow>): DeployCarry[] {
  if (!deployIsLive(deploy)) return [];
  const out: DeployCarry[] = [];
  for (const m of [...merges].sort((a, b) => a.at - b.at)) {
    const hit = carryingDeploys(asAttempt(m), deploys, m.run_id).find((d) => d.id === deploy._id);
    if (!hit) continue;
    out.push({
      ...(m.change_id ? { change_id: m.change_id } : {}), ...(m.task_id ? { task_id: m.task_id } : {}), run_id: m.run_id, ...(m.decision_id ? { decision_id: m.decision_id } : {}),
      merge_sha: m.sha, merged_at: m.at, ...(m.pr_url ? { pr_url: m.pr_url } : {}), how: hit.how,
    });
  }
  return out;
}

/** What one carried problem did after the deploy: its findings in the window, and whether one reopened it. */
export type DeployAfterProblem = { task_id: string; findings: number; reopened: boolean; first_at: number | null };

/** An error group the window saw start or come back. */
export type DeployAfterError = { group_id: string; short_id: string; title: string; kind: "new" | "regressed"; at: number; count: number };

/**
 * What happened after a deploy, over its window: from going live to the next
 * live deploy on the same target, else to now. `quiet` when nothing it
 * carried came back and no error started.
 */
export type DeployAfter = {
  from: number;
  to: number;
  /** The window is still open (no later deploy on the target). */
  open: boolean;
  problems: DeployAfterProblem[];
  errors: DeployAfterError[];
  regressions: number;
  reopened: number;
  new_errors: number;
  quiet: boolean;
};

export function summarizeAfter(from: number, to: number, open: boolean, problems: DeployAfterProblem[], errors: DeployAfterError[]): DeployAfter {
  const regressions = problems.filter((p) => p.findings > 0).length;
  const reopened = problems.filter((p) => p.reopened).length;
  const newErrors = errors.filter((e) => e.kind === "new").length;
  return { from, to, open, problems, errors, regressions, reopened, new_errors: newErrors, quiet: regressions === 0 && errors.length === 0 };
}

/** Which path pushed a deploy. The dev watcher's pushes are not deploys (dev pushes, TargetDevPush). */
export type DeployPushedVia = "deploy.sh";

/** What "the live deploy" reads of a deploy row. */
export type LiveCandidate = {
  target: string;
  status: string;
  repository?: string | null;
  live_at?: number | null;
  created_at: number;
  _creationTime?: number;
};

/**
 * The live deploys among `rows`, the one that went live last first (a tie goes to the row written later): a redeploy
 * or a re-sent status can go live after a deploy created later, so creation order is not what runs. `target` and
 * `repository` narrow them (a row naming no repository matches any).
 */
export function liveDeploys<T extends LiveCandidate>(rows: ReadonlyArray<T>, opts: { target?: string; repository?: string | null } = {}): T[] {
  return rows
    .filter((d) => d.status === "live" && (!opts.target || d.target === opts.target)
      && (!d.repository || !opts.repository || d.repository === opts.repository))
    .sort((a, b) => (b.live_at ?? b.created_at) - (a.live_at ?? a.created_at) || (b._creationTime ?? 0) - (a._creationTime ?? 0));
}

/** The live deploy among `rows` that went live last (liveDeploys). */
export const liveDeployOf = <T extends LiveCandidate>(rows: ReadonlyArray<T>, opts: { target?: string; repository?: string | null } = {}): T | undefined =>
  liveDeploys(rows, opts)[0];

/**
 * Who put a name on a target (changesDeploy.addedBy): the deploy (`deploy`, dp-N) or dev push (`dev_push`, `deploy`
 * null) active last whose adds hold it. `committed_in` names the clean deploy whose diff, read after that push, kept it.
 */
export type AddedBy = {
  name: string;
  deploy: string | null;
  dev_push: boolean;
  by: string | null;
  machine: string | null;
  via: DeployPushedVia | "dev watcher" | null;
  at: number;
  dirty: number;
  committed_in?: string;
};

/** What a list row says of a push (the targets view's history): how many names it added and dropped, never the names. */
export type DeployPushSummary = {
  dirty: number | null;
  machine: string | null;
  pushed_via: DeployPushedVia | null;
  adds_count: number;
  drops_count: number;
};

/**
 * The runner's output kept on a deploy (ct-112105): the last 4,000 characters, about fifty lines. A deploy script that
 * stops prints its cause in its last few lines, and `cast line deploy run` adds at most a dozen of its own after it, so
 * this holds the cause with room to spare. It rides on the deploy row, and list reads load whole rows, so it stays
 * small; only deploys.get hands it out.
 */
export const DEPLOY_OUTPUT_TAIL_MAX = 4000;

/** A deploy as every reader gets it (deploys.list, deploys.get). */
export type DeployView = {
  _id: string;
  short_id: string;
  /** The store's stub key of a deploy asked for from the web. */
  client_key?: string;
  /** The team it deployed for: whose fleet a CLI release's finish forces. */
  team_id?: string | null;
  /** Its access key (`team:<id>` or `user:<id>`): what the deploy files about itself is readable by the same people. */
  workspace?: string;
  project_id: string | null;
  target: string;
  status: DeployStatus;
  trigger: DeployTrigger;
  started_by: DeployStartedBy | null;
  source: string;
  repository: string | null;
  sha: string | null;
  previous_sha: string | null;
  version: string | null;
  url: string | null;
  commits: DeployCommit[];
  carries: Array<DeployCarry & { task_short_id: string | null; task_title: string | null; decision_short_id: string | null; change_short_id?: string; change_title?: string }>;
  note: string | null;
  /** What a deploy of a target asked for (deploys.md DP13): main's head, an earlier sha again, or the rollback; null for a line's deploy or a marker. */
  action?: "deploy" | "redeploy" | "rollback" | null;
  rollback_of?: string | null;
  /** GitHub had no runner for it, so it tried nothing. */
  no_runner?: boolean;
  /** Its own path cancelled it after its send ran, before anything rolled out. */
  path_cancelled?: boolean;
  waits_for?: string | null;
  /** Files under its sources that went out uncommitted with the sha. */
  dirty?: number | null;
  /** The machine that pushed it (its hostname), or for a line deploy the one whose daemon claimed it (its name). */
  machine?: string | null;
  /** The tail of the runner's output when it exited non-zero; deploys.get only, never a list row. */
  output_tail?: string;
  /** Which push path sent it. */
  pushed_via?: DeployPushedVia | null;
  /** Names it put on the target and took off it (`fn:`, `http:`, `index:`, `table:`); a list row has only their counts (DeployPushSummary). */
  adds?: string[];
  drops?: string[];
  created_at: number;
  live_at: number | null;
  finished_at: number | null;
  /** The line-deploy run carrying it, and its steps as that run's stations stand (deploys.md DP8). */
  run_id?: string;
  steps?: DeployStepView[];
};

/** One step of a deploy: a station of its line-deploy run. `returned` is the station that sent a failed step back to the line. */
export type DeployStepView = {
  id: string;
  status: "pending" | "running" | "completed" | "failed";
  started_at?: number;
  completed_at?: number;
};

/** When a deploy counts on a chart: when it went live, else when it was asked for. */
export const deployAt = (d: Pick<DeployView, "live_at" | "created_at">) => d.live_at ?? d.created_at;

/** One line for a deploy's state, the words every surface uses. */
export function deployStateWords(d: Pick<DeployView, "status" | "carries">, after?: Pick<DeployAfter, "regressions" | "new_errors" | "quiet" | "open"> | null): string {
  if (d.status === "requested") return "waiting for its machine";
  if (d.status === "running") return "going out";
  if (d.status === "failed") return "failed";
  if (d.status === "cancelled") return "cancelled";
  if (!after) return "live";
  if (after.regressions) return `${after.regressions} came back`;
  if (after.new_errors) return `${after.new_errors} new error${after.new_errors === 1 ? "" : "s"}`;
  return after.open ? "live, quiet so far" : "quiet";
}
