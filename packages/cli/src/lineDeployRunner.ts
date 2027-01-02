// The daemon's run of a deploy it claimed (its line_deploy command), and the exit report that follows it (ct-112105).
// dp-5862 (Dec 15) was claimed by a daemon whose `cast line deploy run` exited 1 while the backend shed load: the exit
// reached only the daemon log, so the deploy sat at requested for two hours, its output kept nowhere. Now the exit goes
// to the deploy too, with the redacted tail of what the run printed, until the server takes it.
//
// The run lives in a tmux pane of its own, and the process in the pane sends that report (ct-112276). It used to be the
// daemon's child, in the daemon's process group: on Ashot's Main Mac the daemon runs cast from source and launchd
// restarts it on every edit to it, and the restart took the release down with it twice on Dec 15 (dp-5944, dp-5962),
// each time while Send waited on CI. The daemon's resume then found no runner and refused Send (SEND_NOT_RESUMED).

import * as fs from "node:fs";
import * as path from "node:path";
import { dropRecordFile } from "./workspace/recordHold.js";
import { spawn } from "./proc.js";
import { codecastPath } from "./codecastDir.js";
import { liveDeployCheckout } from "./deployCheckout.js";
import { claimPidFile, paneCommand, paneReplaceable, parseRunPane, pidFileClaim, readPaneExit, RUN_PANE_FORMAT, type RunPane } from "./workflow/runResume.js";
import { cliFetch } from "./cliHttp.js";
import { takeShipShare } from "./memoryScope.js";
import { redactSecrets } from "./redact.js";
import { SECRET_PAYLOAD_MAX } from "@codecast/shared/contracts/secrets";
import { DEPLOY_OUTPUT_TAIL_MAX } from "@codecast/shared/contracts/deploys";
import { deployCauseLine } from "@codecast/shared/contracts/lineDeploy";

/** One try at the exit report: taken, or refused with whether trying again can help. */
export type ExitReportAnswer = { ok: true } | { ok: false; retry: boolean; why: string };
export type ExitReport = { deploy: string; exited: number; output: string; note?: string };

/**
 * How long the runner keeps offering an exit report, and the waits between tries: 2 s doubling to a minute, for half an
 * hour. Convex sheds load for seconds to minutes at a time (dp-5862's report was lost inside one such spell), and a
 * deploy left at requested blocks every later auto-deploy, so the report outlasts a long spell rather than giving up
 * inside it.
 */
export const EXIT_REPORT_DEADLINE_MS = 30 * 60 * 1000;
export const exitReportBackoffMs = (attempt: number) => Math.min(60_000, 2_000 * 2 ** attempt);

/**
 * Keeps the last `max` characters of a stream fed in pieces, redacted. The tail goes to a team-visible deploy and the
 * daemon log, and a deploy script can echo a token or dump its environment. So it goes through `redact` (the daemon's
 * redactSecrets, Vault values included) before anyone reads it. The raw text kept runs a secret's maximum size past the
 * cut, and the cut comes after redaction, so a value straddling the cut is still replaced whole.
 */
export function tailKeeper(max: number = DEPLOY_OUTPUT_TAIL_MAX, redact: (text: string) => string = redactSecrets): { feed: (chunk: string) => void; text: () => string } {
  let raw = "";
  return {
    feed: (chunk) => { raw = (raw + chunk).slice(-(max + SECRET_PAYLOAD_MAX)); },
    text: () => redact(raw).slice(-max),
  };
}

/** Send `report` until the server takes it, a refusal says trying again cannot help, or the deadline passes. */
export async function reportUntilTaken(
  send: () => Promise<ExitReportAnswer>,
  opts: { log: (line: string) => void; what: string; sleep?: (ms: number) => Promise<void>; now?: () => number; deadlineMs?: number },
): Promise<{ taken: boolean; attempts: number }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const until = now() + (opts.deadlineMs ?? EXIT_REPORT_DEADLINE_MS);
  for (let attempt = 0; ; attempt++) {
    let answer: ExitReportAnswer;
    try {
      answer = await send();
    } catch (err) {
      answer = { ok: false, retry: true, why: err instanceof Error ? err.message : String(err) };
    }
    if (answer.ok) {
      if (attempt > 0) opts.log(`${opts.what}: taken on try ${attempt + 1}`);
      return { taken: true, attempts: attempt + 1 };
    }
    const wait = exitReportBackoffMs(attempt);
    if (!answer.retry || now() + wait > until) {
      opts.log(`${opts.what}: not taken after ${attempt + 1} tr${attempt ? "ies" : "y"}, giving up (${answer.why.slice(0, 300)})`);
      return { taken: false, attempts: attempt + 1 };
    }
    opts.log(`${opts.what}: not taken (${answer.why.slice(0, 200)}); trying again in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
}

/** One try at posting an exit report to the server: a 5xx, a 429 or no answer can pass; any other refusal will not. */
export function postExitReport(siteUrl: string, apiToken: string): (body: ExitReport) => Promise<ExitReportAnswer> {
  return async (body) => {
    // The machine reporting: an exit from one the deploy moved off is not the deploy's (convex deploySenders.ts).
    const { deviceId } = await import("./remote/device.js");
    const res = await cliFetch(`${siteUrl}/cli/line/deploy/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: apiToken, device_id: deviceId(), ...body }),
    }, { timeoutMs: 30_000 });
    if (res.ok) return { ok: true };
    const text = await res.text().catch(() => "");
    return { ok: false, retry: res.status >= 500 || res.status === 429, why: `HTTP ${res.status}${text ? ` ${text.replace(/\s+/g, " ").slice(0, 200)}` : ""}` };
  };
}

/**
 * The daemon's run of a deploy it claimed (its line_deploy command): `run` is `cast line deploy run dp-N`, fed each
 * piece of its stdout and stderr in the order they came. The daemon log gets the exit and, when it is not 0, the tail of
 * the output; the deploy gets the same exit report, sent until the server takes it. A run that exits 0 went live or
 * found nothing to do, and its steps said so already.
 */
export async function runClaimedDeploy(opts: {
  deploy: string;
  run: (onOutput: (chunk: string) => void) => Promise<number | null>;
  report: (body: ExitReport) => Promise<ExitReportAnswer>;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  /** Masks secrets in the tail before it is logged or reported (default: redactSecrets). */
  redact?: (text: string) => string;
}): Promise<{ code: number; tail: string; reported: boolean | null }> {
  const tail = tailKeeper(DEPLOY_OUTPUT_TAIL_MAX, opts.redact);
  const code = (await opts.run(tail.feed)) ?? 1;
  opts.log(`[LINE] Deploy ${opts.deploy}: exit ${code}`);
  if (code === 0) return { code, tail: tail.text(), reported: null };
  const output = tail.text();
  if (output.trim()) opts.log(`[LINE] Deploy ${opts.deploy} output, last ${output.length} characters:\n${output.replace(/\n$/, "").split("\n").map((l) => `  | ${l}`).join("\n")}`);
  const lastLine = output.trim().split("\n").pop()?.trim() ?? "";
  const cause = deployCauseLine(output) ?? (lastLine || null);
  const { taken } = await reportUntilTaken(
    () => opts.report({ deploy: opts.deploy, exited: code, output, ...(cause ? { note: cause.slice(0, 400) } : {}) }),
    { log: opts.log, what: `[LINE] Deploy ${opts.deploy} exit report`, sleep: opts.sleep, deadlineMs: opts.deadlineMs },
  );
  return { code, tail: output, reported: taken };
}

/** How the daemon runs a cast command (its runCastCommand): with the agent PATH, each piece of output handed over. */
export type RunCast = (argv: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number; onOutput: (chunk: string) => void }) => Promise<{ code: number | null; stderr: string }>;

/** A deploy's run may take this long; past it the run is stopped and reported as failed. CI and an eval gate take hours. */
export const DEPLOY_RUN_CAP_MS = 10 * 60 * 60 * 1000;

/** The tmux session a deploy's run lives in. Named like a workflow run's (runPaneName), so it gets the same server (tmuxRoute.ts). */
export const deployPaneName = (deploy: string): string => `wf-${deploy}`;

/** The pid file the process hosting a deploy's run holds while the run lasts (hostClaimedDeploy). */
export const deployHostPidFile = (deploy: string): string => codecastPath("line-deploys", `${deploy}.pid`);

/** Where the process hosting a deploy's run writes what the daemon log used to get: the exit and the tail. */
export const deployHostLogFile = (deploy: string): string => codecastPath("line-deploys", `${deploy}.log`);

/** Where a deploy's pane records how its host ended, before the host's own log exists: its stderr head and exit (paneCommand). */
export const deployLaunchLog = (deploy: string): string => codecastPath("line-deploys", `${deploy}.launch.log`);

/**
 * The argv a deploy's pane runs: the host as the pane's own command (paneCommand), so nothing is typed into a shell
 * whose rc may ask something at startup and eat the first key (ct-105890), and the tmux session ends with the run.
 * `env` carries what the daemon's own spawn gave the run: the checkout and the agent PATH.
 */
export function deployPaneCommand(cast: string[], deploy: string, env: Record<string, string>): string[] {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  return paneCommand(["/usr/bin/env", ...vars, ...cast, "line", "deploy", "hosted", deploy], { log: deployLaunchLog(deploy), path: env.PATH ?? process.env.PATH ?? "/usr/bin:/bin" });
}

/** The daemon's tmux, for a deploy's pane: the pane's command and when it was made, a new pane running `argv`, a pane closed. */
export interface DeployPanes {
  pane: (name: string) => (RunPane & { createdS: number }) | null;
  start: (name: string, cwd: string, argv: string[]) => Promise<void>;
  kill: (name: string) => void;
  /** How to invoke cast in the pane (resolveCastInvocation). */
  cast: string[];
  /** Added to the pane's environment (the agent PATH). */
  env?: Record<string, string>;
}

/**
 * DeployPanes over a tmux client (`tmux` runs one command and returns its stdout, throwing on failure; `open`, when
 * given, runs the `new-session` without blocking, which on macOS may start the session's own server), as
 * launchWorkflowRun drives a run's pane. The daemon hands over its own.
 */
export function tmuxDeployPanes(t: { tmux: (args: string[]) => string; open?: (args: string[]) => Promise<unknown>; sizeArgs?: string[]; cast: { cmd: string; prefixArgs: string[] }; env?: Record<string, string> }): DeployPanes {
  return {
    pane: (name) => {
      try {
        // list-panes, not display-message (which answers a missing session with nothing and exit 0), and a printable separator (launchWorkflowRun).
        const [created, command, runner] = t.tmux(["list-panes", "-s", "-t", `=${name}`, "-F", `#{session_created}|${RUN_PANE_FORMAT}`]).trim().split("\n")[0].split("|");
        return { ...parseRunPane(command ?? "", runner), createdS: Number(created) || 0 };
      } catch { return null; }
    },
    start: async (name, cwd, argv) => {
      const args = ["new-session", "-d", ...(t.sizeArgs ?? []), "-s", name, "-c", cwd, ...argv];
      await (t.open ? t.open(args) : t.tmux(args));
    },
    kill: (name) => { try { t.tmux(["kill-session", "-t", `=${name}`]); } catch { /* none left */ } },
    cast: [t.cast.cmd, ...t.cast.prefixArgs],
    env: t.env,
  };
}

/** The exit of a cast command run as a child of this process, each piece of its output handed over, killed at `timeoutMs`. The child stays in this process's group, so closing the pane ends it too. */
export function castChild(cast: string[], argv: string[], o: { cwd: string; env: Record<string, string>; timeoutMs: number; onOutput: (chunk: string) => void }): Promise<number | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cast[0], [...cast.slice(1), ...argv], { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      o.onOutput(`${err instanceof Error ? err.message : String(err)}\n`);
      resolve(-1);
      return;
    }
    const timer = setTimeout(() => {
      o.onOutput(`Stopped after ${Math.round(o.timeoutMs / 3_600_000)} h\n`);
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }, o.timeoutMs);
    child.stdout?.on("data", (b) => o.onOutput(String(b)));
    child.stderr?.on("data", (b) => o.onOutput(String(b)));
    child.on("error", (err) => { clearTimeout(timer); o.onOutput(`${err.message}\n`); resolve(-1); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
}

/**
 * `cast line deploy hosted dp-N`, the process in a deploy's pane: it holds the deploy's pid file while the run lasts,
 * runs `cast line deploy run dp-N` as its child in the checkout, shows what it prints in the pane, and reports the exit
 * to the deploy itself (runClaimedDeploy), so the daemon that started it may restart or die meanwhile. A second host for
 * a deploy whose host is alive runs nothing.
 */
export async function hostClaimedDeploy(opts: {
  deploy: string;
  root: string;
  cast: string[];
  report: (body: ExitReport) => Promise<ExitReportAnswer>;
  log?: (line: string) => void;
  echo?: (chunk: string) => void;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): Promise<number> {
  const { deploy, root } = opts;
  const logFile = deployHostLogFile(deploy);
  const log = opts.log ?? ((line: string) => {
    console.log(line);
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 }); fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch { /* the pane still shows it */ }
  });
  const claim = claimPidFile(deployHostPidFile(deploy));
  if ("heldBy" in claim) {
    log(`[LINE] Deploy ${deploy} is already running here (pid ${claim.heldBy}); not running it twice`);
    return 0;
  }
  try {
    const echo = opts.echo ?? ((chunk: string) => { process.stdout.write(chunk); });
    log(`[LINE] Deploy ${deploy}: running in ${root} (pid ${process.pid})`);
    await takeShipShare();
    const r = await runClaimedDeploy({
      deploy,
      run: (onOutput) => castChild(opts.cast, ["line", "deploy", "run", deploy], {
        cwd: root, env: { CODECAST_CWD: root }, timeoutMs: opts.timeoutMs ?? DEPLOY_RUN_CAP_MS,
        onOutput: (chunk) => { echo(chunk); onOutput(chunk); },
      }),
      report: opts.report,
      log,
      sleep: opts.sleep,
    });
    return r.code;
  } finally {
    claim.release();
  }
}

/**
 * The daemon's line_deploy command (deploys.md DP2): the Line page asked for dp-N, and `cast line
 * deploy run` in the checkout that publishes the line runs its steps as the line-deploy graph (DP8). CI and an eval gate
 * take hours, so this answers at once and the run goes on behind it, in a tmux pane of its own that outlives the daemon
 * (`panes`, hostClaimedDeploy), which reports the run's exit. A deploy whose run is alive here, or whose pane is still
 * starting one, starts nothing. Without tmux the run is the daemon's child as before, and the daemon reports it. A
 * refusal before the run (no checkout here) is reported to the deploy the same way as a failed run, or the deploy would
 * wait at requested. args: { deploy, root }.
 */
export async function startLineDeploy(commandArgs: string | undefined, o: { siteUrl: string; token: string; log: (line: string) => void; runCast: RunCast; panes?: DeployPanes | null; nowS?: () => number }): Promise<{ accepted: string; pane?: string; running?: number }> {
  const args = (() => { try { return commandArgs ? JSON.parse(commandArgs) : {}; } catch { return {}; } })();
  if (typeof args.deploy !== "string" || !/^dp-\d+$/.test(args.deploy)) throw new Error("line_deploy needs the deploy's ref (dp-N)");
  const deploy: string = args.deploy;
  const report = postExitReport(o.siteUrl, o.token);
  const settle = (p: Promise<unknown>) => void p.catch((err) => o.log(`[LINE] Deploy ${deploy}: ${err instanceof Error ? err.message : String(err)}`));
  // The repository's main checkout, never the worktree the targets were published from, which goes once its work lands.
  const root = typeof args.root === "string" ? liveDeployCheckout(args.root) : null;
  if (!root) {
    const refusal = `No checkout at ${args.root} on this machine`;
    settle(runClaimedDeploy({ deploy, run: async (onOutput) => { onOutput(`${refusal}\n`); return 1; }, report, log: o.log }));
    throw new Error(refusal);
  }
  if (root !== args.root) o.log(`[LINE] Deploy ${deploy}: runs in the main checkout ${root}, not ${args.root}`);
  const host = pidFileClaim(deployHostPidFile(deploy));
  if (host) {
    o.log(`[LINE] Deploy ${deploy} is already running here (pid ${host.pid}); not starting it twice`);
    return { accepted: deploy, running: host.pid };
  }
  if (o.panes) {
    const name = deployPaneName(deploy);
    const pane = o.panes.pane(name);
    if (!paneReplaceable(pane, o.nowS?.() ?? Date.now() / 1000)) {
      o.log(`[LINE] Deploy ${deploy} already has its pane ${name} (${pane!.command}); not starting it twice`);
      return { accepted: deploy, pane: name };
    }
    try {
      if (pane) o.panes.kill(name);
      fs.mkdirSync(path.dirname(deployLaunchLog(deploy)), { recursive: true, mode: 0o700 });
      dropRecordFile(deployLaunchLog(deploy), "logs");
      await o.panes.start(name, root, deployPaneCommand(o.panes.cast, deploy, { CODECAST_CWD: root, ...o.panes.env }));
      // A host that ended within the start: one its shell could not run (126, 127) never claimed the deploy, so the daemon runs it.
      const ended = readPaneExit(deployLaunchLog(deploy));
      if (ended) {
        const why = `its host exited ${ended.code} at once${ended.stderr.length ? `: ${ended.stderr.slice(0, 5).join(" | ")}` : ""}`;
        if (ended.code === 126 || ended.code === 127) throw new Error(why);
        o.log(`[LINE] Deploy ${deploy}: ${why}`);
        return { accepted: deploy, pane: name };
      }
      o.log(`[LINE] Started deploy ${deploy} in tmux: ${name} (its exit goes to ${deployHostLogFile(deploy)})`);
      return { accepted: deploy, pane: name };
    } catch (err) {
      o.log(`[LINE] Deploy ${deploy}: no pane (${err instanceof Error ? err.message : String(err)}); running it under the daemon, which a daemon restart stops`);
    }
  }
  settle(runClaimedDeploy({
    deploy,
    run: async (onOutput) => {
      const r = await o.runCast(["line", "deploy", "run", deploy], { cwd: root, env: { CODECAST_CWD: root }, timeoutMs: DEPLOY_RUN_CAP_MS, onOutput });
      // A child that never started printed nothing; its spawn error is the output.
      if (r.code === -1 && r.stderr) onOutput(r.stderr);
      return r.code;
    },
    report,
    log: o.log,
  }));
  return { accepted: deploy };
}
