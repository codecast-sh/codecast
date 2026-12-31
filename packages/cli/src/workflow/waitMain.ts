// The change flow's Wait for main station (flows.md FL4): `cast flow
// wait-main` holds a change whose every CI failure also fails on the default
// branch until that branch's own CI is green again, then the run rebases the
// change onto it and runs CI once more. It reads the default branch's CI with
// `gh run list`, so it works for any repository on GitHub Actions.
//
// Main's CI is the push runs of the workflows the repository runs on pull
// requests, the ones the CI station judges: a release or deploy workflow
// dispatched on main is not CI. A commit CI never runs on (a release's version
// bump, pushed by a workflow's token, which starts no workflow) is judged by
// the newest commit under it that CI ran on. A person's commit with no run is
// one CI has not started on yet, unless it was pushed long enough ago that CI
// would have: until then main's head is still to be judged.
//
// Where the repository's own CI pool judges main (`.codecast/ci.toml` names it),
// its verdict decides, read from the commit status codecast's App posts; GitHub's
// runs decide only while the pool has said nothing.
import { defaultExec, type Exec } from "../lineMerge.js";
import { poolCiOn, poolStandsIn } from "./poolCi.js";
import { stationCli, type StationCli } from "./stationReexec.js";

type Run = { databaseId: number; workflowName?: string; headSha: string; status: string; conclusion: string | null; event?: string };

const PASSING = new Set(["success", "neutral", "skipped"]);
/** How far under main's head the wait looks for a commit CI ran on. */
const DEPTH = 100;
/** How long after its commit CI has always started on a person's push: a commit older with no run never gets one. */
const CI_STARTS_MS = 10 * 60_000;
const short = (sha: string) => sha.slice(0, 10);

/** "1h 5m", "23m", "40s". */
export function spoken(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

export type MainCi = {
  head: string;
  /** The commit judged: main's head, or the newest commit under it that CI ran on. */
  judged: string;
  /** Commits on top of the judged one that no CI ran on. */
  skipped: number;
  state: "green" | "red" | "pending";
  /** The workflow runs judging it (none: CI has not started on main's head yet). */
  runs: number;
  failed: Run[];
};

/** Why the judged commit is not main's head, or "" when it is. */
export function judgedWhy(ci: Pick<MainCi, "head" | "skipped">): string {
  if (!ci.skipped) return "";
  return ci.skipped === 1 ? `main's head ${short(ci.head)} has no CI run` : `main's ${ci.skipped} newest commits, up to ${short(ci.head)}, have no CI run`;
}

/** The workflows the repository runs on pull requests, by name; null when gh cannot say. */
function prWorkflows(exec: Exec, cwd: string): Set<string> | null {
  const list = exec("gh", ["run", "list", "--event", "pull_request", "--limit", "50", "--json", "workflowName"], cwd);
  try {
    const names = (JSON.parse(list.stdout) as Array<{ workflowName?: string }>).map((r) => r.workflowName).filter(Boolean) as string[];
    return names.length ? new Set(names) : null;
  } catch { return null; }
}

/** Main's first-parent commits from its head down, newest first: fetched when the checkout does not hold them yet. */
function commitsUnder(exec: Exec, cwd: string, base: string, head: string): string[] {
  const list = () => exec("git", ["rev-list", "--first-parent", `--max-count=${DEPTH}`, head], cwd);
  let r = list();
  if (r.status !== 0) {
    exec("git", ["fetch", "-q", "origin", base], cwd);
    r = list();
  }
  return r.status === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [head];
}

/** Whether CI never runs on a commit that has no run: a bot's push (a workflow's token starts no workflow), or one old enough that CI would have started. */
function noCiComing(exec: Exec, cwd: string, sha: string, now: number): boolean {
  const r = exec("git", ["log", "-1", "--format=%an%x1f%cn%x1f%ct", sha], cwd);
  const [author = "", committer = "", at = ""] = r.stdout.trim().split("\x1f");
  if (r.status !== 0) return false;
  return /\[bot\]$/.test(author) || /\[bot\]$/.test(committer) || now - Number(at) * 1000 >= CI_STARTS_MS;
}

/** How many commits under main's head the wait asks for the pool's status on. */
const POOL_DEPTH = 20;

/**
 * Main's CI as the repository's pool has it, or null when it names no pool, or the pool has said nothing on the newest
 * commits while GitHub runs the workflow too. What could not be read is a reason to wait: with GitHub's workflow off, its
 * last runs are old, and one of them would pass for main's verdict. The newest commit with a verdict judges main. One the pool ran no job on, or gave up on (its run superseded),
 * is passed over like a commit CI never runs on; one it has said nothing on yet is waited for.
 */
function poolMainCi(exec: Exec, cwd: string, base: string, head: string, now: number): MainCi | { reason: string } | null {
  const pool = poolCiOn(exec, cwd, base);
  if (!pool) return null;
  if ("unread" in pool) return { reason: pool.unread };
  // The pool's verdict counts only as codecast's App posted it: anyone who can push can post a status.
  const jq = `[.[] | select(.context == ${JSON.stringify(pool.main)} and .creator.login == "codecast-sh[bot]")][0] // empty | {state, description}`;
  let unsaid: string | null = null;
  const under = commitsUnder(exec, cwd, base, head).slice(0, POOL_DEPTH);
  for (const [i, sha] of under.entries()) {
    const r = exec("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/statuses?per_page=100`, "--jq", jq], cwd);
    const unread = { reason: `gh could not read ${pool.main} on ${short(sha)}` };
    if (r.status !== 0) return unread;
    let status: { state: string; description?: string } | null = null;
    try { status = r.stdout.trim() ? JSON.parse(r.stdout) : null; } catch { return unread; }
    if (!status) { if (!unsaid && !noCiComing(exec, cwd, sha, now)) unsaid = sha; continue; }
    if (status.state === "error" || status.description?.startsWith("not triggered")) continue;
    // A newer commit still to be judged: main is not known green or red until it is.
    if (unsaid) return { head, judged: unsaid, skipped: under.indexOf(unsaid), state: "pending", runs: 0, failed: [] };
    const state = status.state === "success" ? "green" : status.state === "failure" ? "red" : "pending";
    const failed = state === "red" ? [{ databaseId: 0, workflowName: status.description || `${pool.name} failed`, headSha: sha, status: "completed", conclusion: "failure" }] : [];
    return { head, judged: sha, skipped: i, state, runs: 1, failed };
  }
  const standsIn = poolStandsIn(exec, cwd, pool);
  if (!standsIn) return null;
  return { reason: standsIn === true ? `${pool.main} has not reported on main's newest commits` : standsIn.unread };
}

/** The default branch's head and its CI: green, red (with the failed runs), or still going, on the commit it judged. */
export function mainCi(exec: Exec, cwd: string, base: string, now = Date.now()): MainCi | { reason: string } {
  const ls = exec("git", ["ls-remote", "origin", `refs/heads/${base}`], cwd);
  const head = ls.stdout.trim().split(/\s/)[0] ?? "";
  if (!head) return { reason: `cannot read origin's ${base}: ${(ls.stderr || ls.stdout).trim().split("\n")[0] ?? ""}` };
  const pool = poolMainCi(exec, cwd, base, head, now);
  if (pool) return pool;
  const list = exec("gh", ["run", "list", "--branch", base, "--limit", "100", "--json", "databaseId,workflowName,headSha,status,conclusion,event"], cwd);
  let runs: Run[];
  try { runs = JSON.parse(list.stdout) as Run[]; } catch { return { reason: `gh run list failed: ${(list.stderr || list.stdout).trim().split("\n")[0] ?? ""}` }; }
  const ci = prWorkflows(exec, cwd);
  // A run ci.yml's concurrency replaced (cancelled) never judged its commit: the newer run holds it.
  runs = runs.filter((r) => (r.event ?? "push") === "push" && r.conclusion !== "cancelled" && (!ci || ci.has(r.workflowName ?? "")));
  const on = (sha: string) => runs.filter((r) => r.headSha === sha);
  let judged = head;
  let skipped = 0;
  if (!on(head).length) {
    const under = commitsUnder(exec, cwd, base, head);
    const at = under.findIndex((sha) => on(sha).length > 0);
    // No CI run on any of them yet, or one above it that CI may still start on: main's head is still to be judged.
    if (at > 0 && under.slice(0, at).every((sha) => noCiComing(exec, cwd, sha, now))) { judged = under[at]!; skipped = at; }
  }
  // Each workflow by its newest run on the commit.
  const newest = new Map<string, Run>();
  for (const r of on(judged)) {
    const key = r.workflowName ?? String(r.databaseId);
    if (!newest.has(key) || newest.get(key)!.databaseId < r.databaseId) newest.set(key, r);
  }
  const judging = [...newest.values()];
  const failed = judging.filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? ""));
  const state = failed.length ? "red" : judging.length && judging.every((r) => r.status === "completed") ? "green" : "pending";
  return { head, judged, skipped, state, runs: judging.length, failed };
}

/** The failed jobs of the failed runs, as "<workflow>: <job>". */
function redJobs(exec: Exec, cwd: string, failed: Run[]): string[] {
  return failed.flatMap((r) => {
    // The pool's verdict names its failed jobs itself.
    if (!r.databaseId) return [r.workflowName ?? "CI"];
    const view = exec("gh", ["run", "view", String(r.databaseId), "--json", "jobs"], cwd);
    try {
      const jobs = (JSON.parse(view.stdout).jobs ?? []) as Array<{ name: string; conclusion: string | null }>;
      const bad = jobs.filter((j) => j.conclusion && !PASSING.has(j.conclusion)).map((j) => `${r.workflowName ?? "CI"}: ${j.name}`);
      return bad.length ? bad : [r.workflowName ?? `run ${r.databaseId}`];
    } catch {
      return [r.workflowName ?? `run ${r.databaseId}`];
    }
  });
}

/** What the wait is on while main is not green: red since a commit, CI still running on the judged one, or none there yet. */
function pendingWords(ci: MainCi, redSince: string): string {
  const why = judgedWhy(ci);
  const at = redSince ? `red since ${short(redSince)}` : ci.runs ? `CI running at ${short(ci.judged)}` : `no CI run yet at ${short(ci.judged)}`;
  return why ? `${at}; ${why}` : at;
}

export async function waitForMain(args: {
  cwd: string;
  base: string;
  deadlineMs: number;
  intervalMs: number;
  exec?: Exec;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  say?: (line: string) => void;
  /** Moves the wait onto a newer installed CLI between polls (stationReexec.ts). */
  cli?: StationCli;
}): Promise<{ ok: boolean; line: string }> {
  const exec = args.exec ?? defaultExec;
  const now = args.now ?? Date.now;
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const cli = args.cli ?? stationCli();
  const back = cli.resumed<{ start: number; redSince: string }>();
  const start = back?.start ?? now();
  let redSince = back?.redSince ?? "";
  let last: ReturnType<typeof mainCi> | null = null;
  for (;;) {
    last = mainCi(exec, args.cwd, args.base, now());
    if ("state" in last && last.state === "green") return { ok: true, line: `Main CI is green at ${short(last.judged)}${last.skipped ? `: ${judgedWhy(last)}, so the newest commit under it that CI ran on is judged` : ""}.` };
    if ("state" in last && last.state === "red" && !redSince) redSince = last.judged;
    const waited = now() - start;
    if (waited >= args.deadlineMs) break;
    args.say?.("reason" in last
      ? `Waiting for main CI to go green (${last.reason}; ${spoken(waited)} of ${spoken(args.deadlineMs)})`
      : `Waiting for main CI to go green (${pendingWords(last, redSince)}; ${spoken(waited)} of ${spoken(args.deadlineMs)})`);
    await sleep(args.intervalMs);
    await cli.between({ start, redSince });
  }
  if ("reason" in last) return { ok: false, line: `Main CI never read green in ${spoken(args.deadlineMs)}: ${last.reason}.` };
  const jobs = last.failed.length ? redJobs(exec, args.cwd, last.failed) : [];
  const why = judgedWhy(last);
  return { ok: false, line: `Main CI stayed red for ${spoken(args.deadlineMs)}${redSince ? ` (red since ${short(redSince)})` : ""}, at ${short(last.judged)}${why ? ` (${why})` : ""}${jobs.length ? `: ${jobs.join(", ")}` : !last.runs ? ": no CI run on it yet" : ", still running"}.` };
}
