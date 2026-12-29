// A run outlives its runner (the-line.md L9). Runs wait at gates for hours, so
// a machine or daemon restart must not strand one: the runner checkpoints its
// state as it advances, holds a pid file while it drives the run, and a run
// whose pid file names no live process continues from the node it stood at
// (`cast workflow run-daemon <run_id>` on a mid-run row, which the daemon's
// sweep and the trace's Resume both reach).

import { isCarriedOutcome } from "@codecast/shared/contracts/stationOutcome";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { dropRecordFile } from "../workspace/recordHold.js";
import { codecastPath } from "../codecastDir.js";
import { isPidAlive } from "../workspace/chrome.js";
import { tookPastStart } from "@codecast/shared/contracts/runStart";
import { LINE_DEPLOY_GRAPH } from "@codecast/shared/contracts/lineDeploy";
import type { NodeOutcome, WorkflowGraph, WorkflowNode, WorkflowRunState } from "./types";
import { stationNotRun } from "./commandStation";
import { PANE_WRAPPER, RUNNER_EXIT_MARK, readPaneExit } from "../tmuxRoute.js";

// ─── The runner's claim on a run ──────────────────────────

export function runnerPidFile(runId: string): string {
  return codecastPath("workflow-runs", `${runId.replace(/[^\w-]/g, "")}.pid`);
}

/**
 * The tmux session a run's runner lives in on this machine, named after the
 * whole id: the end of one is part date and part checksum, so runs made close
 * together can share it.
 */
export const runPaneName = (runId: string): string => `wf-${runId}`;
/** The name before it held the whole id. A run started then is still in it. */
export const shortRunPaneName = (runId: string): string => `wf-${runId.slice(-6)}`;

/** Where a run pane records how its runner ended: the first lines of its stderr, then its exit code. */
export function runnerLaunchLog(runId: string): string {
  return codecastPath("workflow-runs", `${runId.replace(/[^\w-]/g, "")}.launch.log`);
}

export { RUNNER_EXIT_MARK, readPaneExit };

// The pane's own command (a workflow runner, a line deploy's host): no shell rc runs and nothing is typed, so a shell
// that asks something at startup (oh-my-zsh's update prompt) can no longer eat
// the first keystroke of a typed line. Its arguments are the log file, the
// PATH and the runner's argv, so no part of them is ever quoted into shell
// text. The runner's stderr reaches the pane as before and its first 40 lines
// reach the log; when the runner ends, the exit line is logged and the pane
// exits with the runner's code, which ends the session and its tmux server.
const RUN_PANE_SCRIPT = [
  'log=$1; PATH=$2; export PATH; shift 2; t0=$(date +%s)',
  `{ { "$@" 2>&1 1>&3 3>&-; c=$?; echo "${RUNNER_EXIT_MARK} $c $(( $(date +%s) - t0 ))"; } | awk -v f="$log" -v m="${RUNNER_EXIT_MARK}" '`
    + 'BEGIN { printf "" > f; close(f) } '
    + 'index($0, m " ") == 1 { print >> f; close(f); code = $2; exit } '
    + 'n < 40 { n++; print >> f; close(f) } '
    + '{ print; fflush() } '
    + "END { exit code }' >&2 3>&-; } 3>&1",
].join("\n");

/**
 * The argv a run's tmux pane runs (tmux new-session's command). The runner is
 * the pane's own process tree, so the session and its tmux server (one per
 * session, tmuxRoute.ts) end with the run. A shell left behind kept its server
 * alive forever: 247 of them on 2026-10-23, and every fleet listing asks every
 * server, so message delivery waited 40s on average.
 */
// `automatic`: the daemon's resume of a runner that died, which no person asked for (automaticResumeRefusal).
export function runPaneCommand(cast: string[], runId: string, opts: { log: string; path: string; automatic?: boolean }): string[] {
  return paneCommand([...cast, "workflow", "run-daemon", runId, ...(opts.automatic ? ["--automatic"] : [])], opts);
}

/** The argv a tmux pane runs to run `argv` as its own command, its stderr head and exit logged to `log`, under `path`. */
export function paneCommand(argv: string[], opts: { log: string; path: string }): string[] {
  return ["/bin/sh", "-c", RUN_PANE_SCRIPT, PANE_WRAPPER, opts.log, opts.path, ...argv];
}

/** Start a run's pane through `tmux` (one tmux call). */
export async function startRunPane(
  tmux: (args: string[]) => Promise<unknown>,
  opts: { session: string; cwd: string; cast: string[]; runId: string; path: string; sizeArgs?: string[]; automatic?: boolean },
): Promise<void> {
  const log = runnerLaunchLog(opts.runId);
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  dropRecordFile(log, "logs");
  await tmux(["new-session", "-d", ...(opts.sizeArgs ?? []), "-s", opts.session, "-c", opts.cwd, ...runPaneCommand(opts.cast, opts.runId, { log, path: opts.path, automatic: opts.automatic })]);
}

/** How a run pane's runner ended, from its launch log; null while it runs, or when no pane logged one. */
export function readRunnerExit(runId: string): { code: number; seconds: number; stderr: string[] } | null {
  return readPaneExit(runnerLaunchLog(runId));
}

const SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh", "csh"]);
/** A fresh pane's runner has this long to claim the run before the pane counts as dead. */
export const PANE_CLAIM_GRACE_S = 120;

/**
 * What the daemon reads of a run pane: its current command, and whether it was
 * started with its command as the pane's own (paneCommand: a runner, a deploy host). Such a pane's
 * current command is its wrapper's `sh` while the runner lives, and the pane
 * is gone once it exits, so it is never a shell left behind. Panes an older
 * daemon made started a shell and typed the runner in.
 */
export const RUN_PANE_FORMAT = `#{pane_current_command}|#{m:*${PANE_WRAPPER}*,#{pane_start_command}}`;
export interface RunPane { command: string; runner?: boolean }
export function parseRunPane(field: string, startedWithRunner: string | undefined): RunPane {
  return { command: field, runner: startedWithRunner === "1" };
}

const leftAtShell = (pane: RunPane): boolean => !pane.runner && SHELLS.has(pane.command.replace(/^-/, ""));

/**
 * Whether a run's existing pane may be replaced by a new launch. One run, one
 * pane: a run_workflow command can arrive twice (a daemon restart between
 * launching and reporting hands it to the next daemon), and killing the first
 * pane before its runner claimed the run left the run pending forever. So a
 * pane running its runner, or created moments ago, stays; a pane back at its
 * shell (the runner exited) is replaced.
 */
export function paneReplaceable(pane: (RunPane & { createdS: number }) | null, nowS: number): boolean {
  if (!pane) return true;
  if (!leftAtShell(pane)) return false;
  return nowS - pane.createdS >= PANE_CLAIM_GRACE_S;
}

/** A tmux session that stands where a run's pane would: the run's own (its start command names the run), or a stranger's. */
export interface RunWindow { session: string; own: boolean; pane: RunPane & { createdS: number } }

/**
 * The run's own window on this machine, under its name or the older short one,
 * else a stranger's that holds its name, else null. A stranger's under the
 * short name is no matter: nothing starts there any more.
 */
export function findRunWindow(runId: string, tmux: (args: string[]) => string): RunWindow | null {
  const at = (session: string): RunWindow | null => {
    try {
      // list-panes, not display-message: display-message answers for a missing session with empty output and exit 0.
      // A printable separator: the routed tmux path prints a tab as "_", which read a dead runner's shell as "bash_1791761667", never replaceable.
      const [created, command, runner, own] = tmux(["list-panes", "-s", "-t", `=${session}`, "-F", `#{session_created}|${RUN_PANE_FORMAT}|#{m:*${runId}*,#{pane_start_command}}`]).trim().split("\n")[0].split("|");
      return { session, own: own === "1", pane: { ...parseRunPane(command ?? "", runner), createdS: Number(created) || 0 } };
    } catch {
      return null;
    }
  };
  const named = at(runPaneName(runId));
  if (named?.own) return named;
  const short = at(shortRunPaneName(runId));
  return short?.own ? short : named;
}

/** How long a run pane may sit at a bare shell before the daemon closes it. */
export const DEAD_RUN_PANE_IDLE_S = 30 * 60;

/**
 * The run panes to close: back at their shell (an older daemon's pane whose
 * runner exited, or whose typed `exec` failed, which leaves an interactive
 * shell standing) and idle past DEAD_RUN_PANE_IDLE_S. Nothing reads them and a
 * resume makes its own pane, but each kept its session: 1,420 across the five
 * Union line hosts on 2026-10-27, about 100 a host a day.
 */
export function deadRunPanes(panes: ReadonlyArray<RunPane & { session: string; activityS: number }>, nowS: number): string[] {
  return [...new Set(panes.filter((p) => p.session.startsWith("wf-") && leftAtShell(p) && nowS - p.activityS >= DEAD_RUN_PANE_IDLE_S).map((p) => p.session))];
}

/** Close them, through the daemon's tmux (`tmux` runs one command and resolves to its output, rejecting on failure).
 *  Async because the listing walks every tmux server: done synchronously it froze the daemon's loop for 30 to 80s under load. */
export async function closeDeadRunPanes(tmux: (args: string[]) => Promise<string>, log: (line: string) => void, nowS = Date.now() / 1000): Promise<void> {
  let listed = "";
  try { listed = await tmux(["list-panes", "-a", "-F", `#{session_name}|#{session_activity}|${RUN_PANE_FORMAT}`]); } catch { return; }
  const panes = listed.trim().split("\n").filter(Boolean).map((l) => {
    const [session, activity, command, runner] = l.split("|");
    return { session: session ?? "", activityS: Number(activity) || 0, ...parseRunPane(command ?? "", runner) };
  });
  for (const session of deadRunPanes(panes, nowS)) {
    try { await tmux(["kill-session", "-t", `=${session}`]); log(`[WORKFLOW] closed ${session}: its runner was gone and its shell idle`); } catch { /* gone */ }
  }
}

/** A live runner's hold on a run here: its pid, when it took the run, and the attempt of the run it drives (runAttempt). */
export type RunnerClaim = { pid: number; at: number; attempt?: number };

/** The claim a pid file holds, or null when it names no live process. A run's runner holds one (runnerPidFile), and so does a deploy's host (lineDeployRunner.ts). */
export function pidFileClaim(file: string): RunnerClaim | null {
  try {
    const held = JSON.parse(fs.readFileSync(file, "utf-8"));
    const pid = Number(held.pid);
    if (!isPidAlive(pid)) return null;
    return { pid, at: Number(held.at) || 0, ...(typeof held.attempt === "number" ? { attempt: held.attempt } : {}) };
  } catch {
    return null;
  }
}

/** The claim on `runId` on this machine, or null when no live process holds the run. */
export function runnerClaim(runId: string): RunnerClaim | null {
  return pidFileClaim(runnerPidFile(runId));
}

/** The pid driving `runId` on this machine, or null when no live process does. */
export function liveRunnerPid(runId: string): number | null {
  return runnerClaim(runId)?.pid ?? null;
}

/**
 * Which attempt of its run a row is on: when the run was last sent off again as a new attempt (a stopped run resumed,
 * workflow_runs.resumeRunAt), else when it was made. The server tells attempts apart the same way (orgLineMerge runAttempt).
 */
export function runAttempt(run: { visits_reset_at?: number | null; created_at?: number | null } | null | undefined): number | undefined {
  return run?.visits_reset_at ?? run?.created_at ?? undefined;
}

/** How far a machine's clock may stand from the server's, for a claim that is judged by when it was taken. */
export const CLAIM_CLOCK_SLACK_MS = 60_000;

/**
 * Whether a live runner holds the run for an attempt that is over. A cancel ends the run on the server while its runner
 * may still be alive here, and the runner learns of it only at its next look (a station's command looks every 30 s, a
 * hold never). A resume soon after starts a new attempt and turns the run back to running first, so that runner never
 * sees the end, and it holds the run against the new attempt's own runner: ct-94073 and ct-97432 sat at Cleared for an
 * hour behind runners still waiting in their earlier attempt's Ready to land (2026-12-15). A claim names its attempt;
 * one written before claims did is judged by when it was taken.
 */
export function leftoverClaim(claim: RunnerClaim, attempt: number | undefined): boolean {
  if (attempt === undefined) return false;
  if (claim.attempt !== undefined) return claim.attempt < attempt;
  return claim.at > 0 && claim.at < attempt - CLAIM_CLOCK_SLACK_MS;
}

/** The pid driving the attempt `runId` is on now here: null when no live process holds the run, or the one that does is left over from an attempt that ended. */
export function currentRunnerPid(runId: string, attempt: number | undefined): number | null {
  const claim = runnerClaim(runId);
  return claim && !leftoverClaim(claim, attempt) ? claim.pid : null;
}

/**
 * Stop this machine's runner on `runId`, if one is alive, and wait for it to exit. SIGTERM is the machine going away
 * under the runner: it reports nothing and ends its stations' processes (runner.ts stopRunOnSignals). Returns the pid
 * it stopped, or null when none held the run; throws when the runner did not exit.
 */
export async function stopRunner(runId: string, ref: string = runId, waitMs = 5_000): Promise<number | null> {
  const pid = liveRunnerPid(runId);
  if (!pid) return null;
  try { process.kill(pid, "SIGTERM"); } catch { /* it went first */ }
  for (const until = Date.now() + waitMs; liveRunnerPid(runId) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100));
  if (liveRunnerPid(runId)) throw new Error(`The runner on ${ref} (pid ${pid}) did not stop`);
  return pid;
}

/**
 * Clear the way on this machine for the attempt `runId` is on now (`attempt`, from the row as the server has it): a
 * live runner driving that attempt keeps the run and is returned as `heldBy`, and one left over from an attempt that
 * ended is stopped and returned as `stopped` (leftoverClaim). A leftover that would not stop still holds the run.
 */
export async function clearWayForAttempt(runId: string, attempt: number | undefined): Promise<{ heldBy?: number; stopped?: number }> {
  const claim = runnerClaim(runId);
  if (!claim) return {};
  if (!leftoverClaim(claim, attempt)) return { heldBy: claim.pid };
  return (await stopRunner(runId).then(() => true, () => false)) ? { stopped: claim.pid } : { heldBy: claim.pid };
}

/**
 * Whether a daemon restarts a run's live runner so the run goes on with newer
 * flow versions. A runner holds the graph it loaded when it started; a re-pin
 * moves the run's record (restart_at) but not that graph. The runner is
 * stopped only while the run waits at a gate (a resumed gate is polled, never
 * asked again), once per re-pin, and only while the daemon may still resume
 * the run, so a stopped runner is always started again.
 */
export function restartsForNewerFlow(run: { status: string; restart_at?: number | null }, restartedFor: number | undefined, mayResume: boolean): boolean {
  return run.status === "paused" && !!run.restart_at && restartedFor !== run.restart_at && mayResume;
}

/**
 * Claim `runId` for this process: one runner per run, so a resume never
 * drives a run a live runner still holds. Returns the release, or the pid of
 * the live holder. A holder that died (SIGKILL, a reboot) leaves a pid file
 * naming no process, which the next claim takes over. The claim names the
 * attempt this runner drives (runAttempt), so a daemon starting the run's
 * next attempt can tell this runner is left over (leftoverClaim).
 */
export function claimRun(runId: string, attempt?: number): { release: () => void } | { heldBy: number } {
  return claimPidFile(runnerPidFile(runId), attempt);
}

/** Claim `file` for this process (claimRun): the release, or the pid of the live process that holds it. */
export function claimPidFile(file: string, attempt?: number): { release: () => void } | { heldBy: number } {
  const held = pidFileClaim(file)?.pid;
  if (held && held !== process.pid) return { heldBy: held };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), ...(attempt !== undefined ? { attempt } : {}) }), { mode: 0o600 });
  const release = () => {
    process.removeListener("exit", release);
    try {
      if (Number(JSON.parse(fs.readFileSync(file, "utf-8")).pid) === process.pid) fs.unlinkSync(file);
    } catch {}
  };
  process.once("exit", release);
  return { release };
}

// ─── A waiting runner continues on current code ───────────
//
// A run waits at a gate for hours in one process, and that process holds the
// stations it parsed at start (the parser inlines every @file prompt) and the
// runner code it loaded. When a gate is answered and either has changed on
// disk since, the runner hands the run to a fresh runner (`cast workflow
// run-daemon`), which resumes it at the answered gate from the checkpoint and
// reads the graph file again (daemonGraph.ts), so the stations after the
// answer are the ones on disk.

/** What a runner loaded, by file: its graph's files and its own code. Two stamps differ when any changed. */
export function runnerStamp(graph: { sources?: string[] }, codeFiles: string[] = runnerCodeFiles()): string {
  return [...(graph.sources ?? []), ...codeFiles].map((f) => {
    try {
      const s = fs.statSync(f);
      return `${f}:${s.mtimeMs}:${s.size}`;
    } catch {
      return `${f}:-`;
    }
  }).join("\n");
}

/** The runner's own code: the workflow modules beside this one (a source checkout) with the briefs they bundle (presenter.md), and the executable running them. */
export function runnerCodeFiles(): string[] {
  const files = [process.execPath];
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const f of fs.readdirSync(dir)) if (/\.(ts|js|md)$/.test(f) && !/\.test\./.test(f)) files.push(path.join(dir, f));
  } catch {}
  return files;
}

/**
 * Hand `runId` to a fresh runner and exit with its outcome. The claim is let
 * go first, so the new runner takes the run; the row is left as the answer
 * left it, so the new runner finds the gate answered.
 */
export async function handOffRun(runId: string, argv: string[]): Promise<never> {
  const file = runnerPidFile(runId);
  try {
    if (Number(JSON.parse(fs.readFileSync(file, "utf-8")).pid) === process.pid) fs.unlinkSync(file);
  } catch {}
  const { spawn } = await import("../proc.js");
  const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env: process.env });
  const code = await new Promise<number>((resolve) => {
    child.on("exit", (c) => resolve(c ?? 1));
    child.on("error", () => resolve(1));
  });
  process.exit(code);
}

// ─── The checkpoint ───────────────────────────────────────

/** What a runner needs to continue a run where it stood: written after every step. */
export interface RunCheckpoint {
  run_id: string;
  /** The node the run is at: running (`started`, its visit counted) or routed to next. */
  node_id: string;
  started: boolean;
  visit_counts: Record<string, number>;
  completed: string[];
  node_outcomes: Record<string, NodeOutcome>;
  context: Record<string, string>;
  at: number;
}

/** Beside the run's other files ($run_dir), one per run: a later run on the same cause shares the directory. */
export function checkpointPath(runDir: string, runId: string): string {
  return path.join(runDir, "runs", `${runId.replace(/[^\w-]/g, "")}.json`);
}

export function writeCheckpoint(runDir: string, runId: string, state: WorkflowRunState, nodeOutcomes: Record<string, NodeOutcome>, next?: string): void {
  const file = checkpointPath(runDir, runId);
  const body: RunCheckpoint = {
    run_id: runId,
    node_id: next ?? state.currentNodeId,
    started: !next,
    visit_counts: state.visitCounts,
    completed: state.completed,
    node_outcomes: nodeOutcomes,
    context: state.context,
    at: Date.now(),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Whole or not at all: a runner killed mid-write must not leave half a file.
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(body));
    fs.renameSync(`${file}.tmp`, file);
  } catch {}
}

export function readCheckpoint(runDir: string, runId: string): RunCheckpoint | null {
  const read = (dir: string): RunCheckpoint | null => {
    try {
      const cp = JSON.parse(fs.readFileSync(checkpointPath(dir, runId), "utf-8"));
      return cp?.run_id === runId && typeof cp.node_id === "string" && cp.context ? cp : null;
    } catch {
      return null;
    }
  };
  const here = read(runDir);
  if (here) return here;
  // A run moved onto a renamed graph (a trial card sent back to rebuild on the current line) has a new run directory;
  // its checkpoint, named by the run's id, still sits in the directory the old graph gave it.
  try {
    for (const sibling of fs.readdirSync(path.dirname(runDir))) {
      const cp = read(path.join(path.dirname(runDir), sibling));
      if (cp) return cp;
    }
  } catch {}
  return null;
}

// ─── Where a run continues ────────────────────────────────

/** The run row's facts a resume reads (workflow_runs, via /cli/workflow-runs/get). */
export interface ResumeRow {
  status: string;
  current_node_id?: string | null;
  /** The machine driving the run: only it records a refused resume as the run's failure (runFailure.ts resumeRefused). */
  runner_device?: string | null;
  node_statuses?: Array<{ node_id: string; status: string; outcome?: string | null; session_id?: string | null; completed_at?: number | null }>;
  gate_node_id?: string | null;
  gate_response?: string | null;
  /** The chosen option's own words, when a decision answered the gate (workflow_runs answeredOptionLabel). */
  gate_answer?: string | null;
  gate_decision_id?: string | null;
  gate_choices?: Array<{ key: string; label: string; target?: string }> | null;
  waiting_on_session?: { node_id: string } | null;
  /** Who may read the run (`team:<id>`, `user:<id>`); `team_id` only routes it. */
  workspace?: string | null;
  team_id?: string | null;
  no_subject?: boolean | null;
  /** A trial run's card waiting at its gate (lineTrial.ts): asked of nobody, so no decision id, but asked all the same. */
  gate_card?: string | null;
  /** When a failed run was resumed at a station as a new attempt (`cast workflow resume`): visits count again from then. */
  visits_reset_at?: number | null;
}

/** Why a resume nobody asked for fails a deploy's Send rather than running it again (automaticResumeRefusal). */
export const SEND_NOT_RESUMED = "the runner died during Send; not resumed, so a stale sha cannot go out late";

/**
 * Why the daemon's own resume of a runner that died (`cast workflow run-daemon --automatic`) must not run `nodeId`
 * again, or null when it resumes as any other. `flowSlug` is the run's workflow (RunOptions.flowSlug). A line-deploy's
 * Send is the one: its runner died at Send's 90-minute timeout and the daemon started Send over, so a deploy that had
 * already failed sat waiting for a worktree and would have sent its old sha hours late (dp-5774, Dec 15). Failing it
 * sends the run to Returned, which reports the deploy failed, and the next automatic pass sends the target fresh. A
 * person's `cast workflow resume --at send` still runs it.
 */
export function automaticResumeRefusal(flowSlug: string | undefined, nodeId: string): string | null {
  return flowSlug === LINE_DEPLOY_GRAPH && nodeId === "send" ? SEND_NOT_RESUMED : null;
}

/** Fails, once, the station a resume nobody asked for must not run again (`resumed.refused`, automaticResumeRefusal). */
export function refuseResumedStation(node: WorkflowNode, context: Record<string, string>, resumed: { refused?: string }): NodeOutcome {
  const why = resumed.refused;
  resumed.refused = undefined;
  return stationNotRun(node, context, `${node.label} did not run: ${why}`);
}

/** A row is mid-run when it is live and a runner reported past its start. */
export function isMidRun(row: ResumeRow): boolean {
  return (row.status === "running" || row.status === "paused") && tookPastStart(row);
}

export interface ResumePoint {
  node_id: string;
  /** Restored state; the node at `node_id` runs next and counts its visit then. */
  visit_counts: Record<string, number>;
  completed: string[];
  node_outcomes: Record<string, NodeOutcome>;
  context: Record<string, string>;
  /** The gate the run stood at: its answer when one arrived while nothing drove it; `open` when it still waits on a decision that was asked (a gate whose ask failed is asked again). */
  gate: { node_id: string; response: string | null; open: boolean } | null;
  /** The hands session stations had running when the runner died, by station (a fanout's session branches each have one), to wait on again rather than start anew. */
  hands: Record<string, string>;
  /** A fanout's branches that finished green before its runner died: their outputs are in the checkpoint, so only the rest run again. */
  finished: string[];
  /** When the fanout's round began, before its runner died: a verdict its branches wrote since then is this round's. */
  round_started?: number;
  from: "checkpoint" | "row";
}

/**
 * A bare key picked on a card hands on the option's own words: they are the
 * instruction the card wrote for it, and a Revise answered by its key alone
 * otherwise sent the build back with nothing to do differently (sd-1415).
 */
export function withOptionWords(response: string, words?: string | null): string {
  const key = response.trim();
  return words?.trim() && /^\[?\w{1,3}\]?$/.test(key) ? `${key}: ${words.trim()}` : response;
}

/**
 * A new attempt: every station's visits count again. max_visits stops a loop
 * within one attempt; a resume at a station and a person's answer at a gate
 * each start the next attempt, so neither lands on a spent count.
 */
export function clearVisits(visitCounts: Record<string, number>, context: Record<string, string>): void {
  for (const id of Object.keys(visitCounts)) delete visitCounts[id];
  // A subject station's kept brief (runner.ts BriefLeft) belongs to the visit it went in, so it goes with the visits.
  for (const key of Object.keys(context)) if (key.endsWith(".visits") || key.endsWith(".brief")) delete context[key];
}

/**
 * Where `row` continues in `graph`, from the runner's checkpoint when this
 * machine has one, else from what the row holds (each finished node's
 * outcome and session). The row decides the node: it is what every surface
 * shows, and a gate answered while nothing drove the run is answered there.
 * Null when the node the row stands at is not in the graph.
 */
export function resumePoint(graph: WorkflowGraph, row: ResumeRow, checkpoint: RunCheckpoint | null): ResumePoint | null {
  // A runner that died between finishing a node and reporting the next one
  // left the row on the finished node and the checkpoint on the next: the
  // checkpoint's route stands, so the finished node does not run twice.
  // A failed run resumed at a station (cast workflow resume) since the
  // checkpoint was written: the station a person named stands, and the visits
  // the earlier attempt used count no more (max_visits stops a loop within
  // one attempt). A checkpoint written since the resume is this attempt's own.
  const newAttempt = !!row.visits_reset_at && !(checkpoint && checkpoint.at > row.visits_reset_at);
  // A fanout's branch runs only inside its fanout: resumed on its own it skips its siblings and passes the fanin
  // without their output (Union's review resumed alone, its CI never run, 2026-11-21). A row a branch moved onto
  // its own id stands at the fanout.
  const reported = row.current_node_id || checkpoint?.node_id;
  const rowNode = reported ? fanoutOf(graph, reported) ?? reported : reported;
  const routedOn = !newAttempt && !!checkpoint && !checkpoint.started && checkpoint.completed[checkpoint.completed.length - 1] === rowNode;
  const nodeId = routedOn ? checkpoint!.node_id : rowNode;
  if (!nodeId || !graph.nodes.has(nodeId)) return null;
  const node = graph.nodes.get(nodeId)!;
  const atCheckpoint = checkpoint?.node_id === nodeId ? checkpoint : null;

  let visit_counts: Record<string, number>;
  let completed: string[];
  let node_outcomes: Record<string, NodeOutcome>;
  let context: Record<string, string>;
  if (atCheckpoint) {
    ({ visit_counts, completed, node_outcomes, context } = structuredClone(atCheckpoint));
    // A started node counted its visit; it counts again when it runs.
    if (atCheckpoint.started && visit_counts[nodeId]) visit_counts[nodeId]--;
  } else {
    visit_counts = {};
    completed = [];
    node_outcomes = {};
    // A row moved to another node than the checkpoint stands at (a trial card's run sent back to rebuild on main)
    // keeps the values the run had made: its worktree, its proof's files. The row's outcomes below still decide history.
    context = checkpoint ? structuredClone(checkpoint.context) : {};
    const done = (row.node_statuses ?? [])
      .filter((n) => n.node_id !== nodeId && (n.status === "completed" || n.status === "failed"))
      .sort((a, b) => (a.completed_at ?? 0) - (b.completed_at ?? 0));
    for (const n of done) {
      // "carried" is the record's word for a station that ended red and went on as a success: the graph routed it as one.
      const outcome = isCarriedOutcome(n.outcome) ? "success" : n.outcome || (n.status === "failed" ? "failure" : "success");
      if (isCarriedOutcome(n.outcome)) context[`${n.node_id}.carried`] = "true";
      visit_counts[n.node_id] = 1;
      completed.push(n.node_id);
      node_outcomes[n.node_id] = outcome;
      context[`${n.node_id}.outcome`] = outcome;
      if (n.session_id) context[`${n.node_id}.session_id`] = n.session_id;
    }
    const last = done[done.length - 1];
    if (last) context["outcome"] = node_outcomes[last.node_id];
  }

  if (newAttempt) clearVisits(visit_counts, context);

  // The round a checkpoint taken inside the fanout stands in; one taken elsewhere holds nothing of a round to go on with.
  // A new attempt starts a round of its own: the change may have been fixed since, and a verdict or a hand of the
  // stopped attempt speaks for the code before that. What is not gone on with leaves the context too: the run saves a
  // checkpoint before its next round begins, and a restart from that one would take the old round for its own.
  const branchesOf = (id: string) => graph.edges.filter((e) => e.from === id).map((e) => e.to);
  const round = node.type === "parallel_fanout" && atCheckpoint?.started && !newAttempt ? atCheckpoint.context : null;
  for (const n of graph.nodes.values()) if (n.type === "parallel_fanout" && !(round && n.id === nodeId)) for (const key of ["finished", "started_at"]) delete context[`${n.id}.${key}`];
  if (newAttempt && node.type === "parallel_fanout") for (const id of branchesOf(nodeId)) for (const key of ["session_id", "conversation_id"]) delete context[`${id}.${key}`];

  const asked = !routedOn && row.gate_node_id === nodeId;
  // A gate asked again on a graph that has grown stations before it since the
  // run passed there (a lost card picked up on the graph file as it is now):
  // the run first makes what the gate now reads, from the earliest such station.
  const unmade = node.type === "human" && !asked ? unmadeBefore(graph, nodeId, completed) : null;
  if (unmade) return { node_id: unmade, visit_counts, completed, node_outcomes, context, gate: null, hands: {}, finished: [], from: atCheckpoint ? "checkpoint" : "row" };
  const gate = node.type === "human"
    ? { node_id: nodeId, response: asked && row.gate_response ? withOptionWords(row.gate_response, row.gate_answer) : null, open: asked && row.status === "paused" && (!!row.gate_decision_id || !!row.gate_card) }
    : null;
  const finished = (round?.[`${nodeId}.finished`] ?? "").split(" ").filter(Boolean);
  const round_started = Number(round?.[`${nodeId}.started_at`]) || undefined;
  const stations = node.type === "parallel_fanout" ? (newAttempt ? [] : branchesOf(nodeId)).filter((id) => !finished.includes(id)) : [nodeId];
  const hands: Record<string, string> = {};
  for (const id of stations) {
    const hand = atCheckpoint?.context[`${id}.conversation_id`];
    if (hand && graph.nodes.get(id)?.backend === "session") hands[id] = hand;
  }
  return { node_id: nodeId, visit_counts, completed, node_outcomes, context, gate, hands, finished, ...(round_started ? { round_started } : {}), from: atCheckpoint ? "checkpoint" : "row" };
}

/** The fanout `nodeId` is a branch of, or null. */
export function fanoutOf(graph: WorkflowGraph, nodeId: string): string | null {
  return graph.edges.find((e) => e.to === nodeId && graph.nodes.get(e.from)?.type === "parallel_fanout")?.from ?? null;
}

/**
 * The station a run must make before `target` on this graph when the run never
 * passed through it: walking back from the target over stations the run has
 * not completed, the first one entered from a station it has (the latest such
 * entry wins). Null when any way straight into the target is from a completed one.
 */
export function unmadeBefore(graph: WorkflowGraph, target: string, completed: string[]): string | null {
  const done = new Map(completed.map((id, i) => [id, i]));
  // Entered the target straight from a station it made: nothing is missing.
  if (graph.edges.some((e) => e.to === target && done.has(e.from))) return null;
  const seen = new Set<string>([target]);
  let best: { id: string; at: number } | null = null;
  const walk = (id: string) => {
    for (const e of graph.edges) {
      if (e.to !== id) continue;
      const at = done.get(e.from);
      if (at !== undefined) {
        if (id !== target && (!best || at > best.at)) best = { id, at };
      } else if (!seen.has(e.from)) {
        seen.add(e.from);
        walk(e.from);
      }
    }
  };
  walk(target);
  return (best as { id: string; at: number } | null)?.id ?? null;
}
