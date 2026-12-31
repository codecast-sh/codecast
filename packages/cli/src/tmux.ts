import { dropRecordFile } from "./workspace/recordHold.js";
import { execFileSync, spawnSync, execFileAsync, TOOL_PATH, whichBin, installCommandFor, installHintFor } from "./proc.js";
import { snapshotProcessTable, snapshotProcessTableAsync, tmuxServerRows, type ProcRow } from "./processTable.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";
import { startLaunchdJob, startLaunchdJobAsync, stopLaunchdJob } from "./launchdJob.js";
import { tmuxSessionEnvUpdates } from "./processEnv.js";
import { joinListings, ownServerSession, paneLogOf, readPaneExit, routeTmuxArgs, runRouted, runRoutedSync, sessionServerKey, sessionSocketName, splitServerFlags, tmuxCallWrites, tmuxSocketDir } from "./tmuxRoute.js";
import { fleetInventory } from "./tmuxFleetInventory.js";
import { scrubQuietLeak, scrubQuietLeakSync } from "./tmuxQuietEnv.js";

const ENRICHED_PATH = TOOL_PATH;

let _hasTmux: boolean | null = null;
// Installed means a tmux executable on the tool PATH, found by walking the PATH
// rather than spawning `tmux -V`: dozens of daemon paths ask, and under load a
// synchronous spawn held the event loop for up to 146s a call (890s in one
// stretch on 2026-11-10, every caller re-spawning after the last timed out).
// A negative answer is re-checked, so an install after boot is noticed; a
// positive one is final.
let _hasTmuxCheckedAt = 0;
const HAS_TMUX_RECHECK_MS = 60_000;

// ── Starting a session never replaces a live server ──────────────────────────
// A tmux client whose command may start the server (new-session, start-server)
// answers a refused connect by unlinking the socket and starting a NEW server.
// A server too loaded to accept reads exactly like a dead one, so at load 970
// on 2026-10-06 one `new-session` replaced the socket of the server holding 87
// working agents; they became unreachable and the stale-generation sweep then
// killed them all. So every such command runs with -N (never start) first, and
// starts a server only when none can be holding the socket.
const TMUX_SERVER_STARTERS = new Set(["new-session", "new", "start-server", "start"]);
export function startsTmuxServer(args: string[]): boolean {
  return TMUX_SERVER_STARTERS.has(args[0] ?? "");
}

export class TmuxServerBusyError extends Error {
  constructor() {
    super("TMUX_SERVER_BUSY: the tmux server is not accepting connections; not starting another over it");
    this.name = "TmuxServerBusyError";
  }
}

/** What a failed `-N` attempt says: no socket file ("absent"), a socket nobody
 *  accepts on ("refused"), a tmux older than -N ("unsupported"), or a failure
 *  of the command itself ("other"). */
export function tmuxNoStartFailure(stderr: string): "absent" | "refused" | "unsupported" | "other" {
  if (/error connecting to .+ \(No such file or directory\)|no server running on /i.test(stderr)) return "absent";
  if (/error connecting to .+ \(Connection refused\)/i.test(stderr)) return "refused";
  if (/(unknown|illegal|invalid) option|^usage: tmux/im.test(stderr)) return "unsupported";
  return "other";
}

/** Whether a refused socket still has its server. Only the default socket can
 *  be read off the process table; a private one (TMUX_TMPDIR) keeps the plain
 *  start. An empty table is a ps that failed, which is no proof of absence. */
export function refusedTmuxServerIsLive(procs: ProcRow[], env: Record<string, string | undefined> = process.env): boolean {
  if (env.TMUX_TMPDIR) return false;
  return procs.length === 0 || tmuxServerRows(procs, process.getuid?.()).length > 0;
}

const stderrOf = (err: unknown): string => {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf-8") : "";
};

/** Run a server-starting tmux command through `run`, which throws with
 *  `.stderr` on failure. Throws TmuxServerBusyError instead of replacing a
 *  live server's socket. */
export function startTmuxGuardedSync<T>(
  args: string[],
  run: (args: string[]) => T,
  serverIsLive: () => boolean = () => refusedTmuxServerIsLive(snapshotProcessTable()),
): T {
  try {
    return run(["-N", ...args]);
  } catch (err) {
    const failure = tmuxNoStartFailure(stderrOf(err));
    if (failure === "other") throw err;
    if (failure === "refused" && serverIsLive()) throw new TmuxServerBusyError();
    return run(args);
  }
}

export async function startTmuxGuarded<T>(
  args: string[],
  run: (args: string[]) => Promise<T>,
  serverIsLive: () => Promise<boolean> = async () => refusedTmuxServerIsLive(await snapshotProcessTableAsync()),
): Promise<T> {
  try {
    return await run(["-N", ...args]);
  } catch (err) {
    const failure = tmuxNoStartFailure(stderrOf(err));
    if (failure === "other") throw err;
    if (failure === "refused" && await serverIsLive()) throw new TmuxServerBusyError();
    return run(args);
  }
}

// ── Every tmux call: its own server for an agent session, routed otherwise ─────
// tmuxRoute.ts says why each agent session has a server of its own. These two
// drivers are the one place a tmux call is turned into argv: an agent session's
// `new-session` starts that session's server as a launchd job, a call naming a
// session reaches the server it lives on, a fleet listing asks every server,
// and anything that may start a server still goes through the -N guard.
// `exec` throws with `.stderr` on failure; `join` merges a fleet listing's
// answers (and is handed nothing for a server start, which prints nothing).
type TmuxEnv = Record<string, string | undefined>;

export function runTmuxSync<T>(args: string[], env: TmuxEnv, exec: (argv: string[]) => T, join: (results: T[]) => T): T {
  const own = ownServerSession(args, env);
  if (own) {
    fleetInventory.invalidate(path.join(tmuxSocketDir(env), sessionSocketName(own)));
    startSessionServerSync(own, args, env, exec);
    return join([]);
  }
  const run = (argv: string[]) => {
    if (!startsTmuxServer(withoutGlobals(argv))) return exec(argv);
    scrubQuietLeakSync(argv, (a) => stdoutText(exec(a)));
    return startTmuxGuardedSync(argv, exec);
  };
  const argvs = routeTmuxArgs(args, env);
  if (argvs.length === 1) {
    noteTmuxWrite(argvs[0], env);
    const ending = isOwnServerKill(argvs[0], env) ? ownServerEnding(argvs[0], env, () => stdoutText(exec(serverPidQuery(argvs[0])))) : null;
    if (ending) {
      const result = run(argvs[0]);
      while (ending.pending()) sleepSync(OWN_SERVER_POLL_MS);
      ending.settle();
      return result;
    }
  }
  return runRoutedSync(argvs, run, join, env);
}

// ── A kill that ends a session's own server returns once that server is gone ──
// A session's own server exits when its last session is killed, but about
// 100ms after kill-session returns, and its socket file can outlive it by
// seconds. Every scheduled run reuses its pane name (ct-<agent>-<id>), and
// spawnAgentTmux kills the last run's session right before its new-session, so
// that new-session reached the exiting server: "server exited unexpectedly",
// "duplicate session", or a session made in the dying server that took it
// along, leaving the next call with "can't find pane" (12 of 167 scheduled
// starts on one Mac, 2026-12-15). So such a kill waits for the server process
// to exit, then removes the socket it left, and the next start launches a
// fresh server without probing a dead one. The socket is removed only while it
// is still the file that server made: a start of the same name in that gap
// binds a new one, and removing that would strand the new server's agent.
const OWN_SERVER_EXIT_MS = 3_000;
const OWN_SERVER_POLL_MS = 20;
const SERVER_PID_FORMAT = "#{pid} #{server_sessions}";

function serverPidQuery(argv: string[]): string[] {
  const [server, cmd] = splitServerFlags(argv);
  const target = cmd[0] === "kill-server" ? null : flagAfter(cmd, "-t");
  return [...server, "display-message", "-p", ...(target ? ["-t", target] : []), SERVER_PID_FORMAT];
}

const flagAfter = (args: string[], flag: string): string | null => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Which file sits at `socketPath` now, `null` when none does. The inode alone
 * is not enough: Linux gives a removed file's inode to the next file made in
 * the same directory, so a new server's socket can carry the old one's number.
 * Its modification time is fresh, and tmux's chmod of a live socket (on attach
 * and detach) moves only the change time, so the pair names one file.
 */
function socketIdentity(socketPath: string): string | null {
  try {
    const st = fs.statSync(socketPath, { bigint: true });
    return `${st.dev}:${st.ino}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

export type OwnServerEndingDeps = {
  alive?: (pid: number) => boolean;
  socketId?: (socketPath: string) => string | null;
  now?: () => number;
};

/**
 * When `argv` kills the last session on a session's own server (or that
 * server): `pending` is true until that server has exited or the wait ran
 * out, and `settle` then removes the socket it left. `null` for any other
 * call, and when the server cannot say its pid: the kill then runs as it
 * always has. Call it before the kill, which it reads the socket's identity
 * ahead of.
 */
export function ownServerEnding(
  argv: string[],
  env: TmuxEnv,
  readPid: () => string,
  deps: OwnServerEndingDeps = {},
): { pending: () => boolean; settle: () => void } | null {
  const { alive = pidAlive, socketId = socketIdentity, now = Date.now } = deps;
  const socketPath = sessionServerKey(argv, env);
  if (!socketPath || !isOwnServerKill(argv, env)) return null;
  const verb = splitServerFlags(argv)[1][0];
  let answer = "";
  try { answer = readPid(); } catch { return null; }
  const [pidText, sessionsText] = answer.trim().split(/\s+/);
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (verb === "kill-session" && Number(sessionsText) > 1) return null;
  const socketBefore = socketId(socketPath);
  let deadline: number | null = null;
  return {
    pending: () => {
      deadline ??= now() + OWN_SERVER_EXIT_MS;
      return alive(pid) && now() < deadline;
    },
    settle: () => {
      fleetInventory.invalidate(socketPath);
      if (alive(pid) || socketBefore === null || socketId(socketPath) !== socketBefore) return;
      fs.rmSync(socketPath, { force: true });
    },
  };
}

function isOwnServerKill(argv: string[], env: TmuxEnv): boolean {
  const verb = splitServerFlags(argv)[1][0];
  return (verb === "kill-session" || verb === "kill-server") && sessionServerKey(argv, env) !== null;
}

async function runEndingOwnServer<T>(argv: string[], env: TmuxEnv, exec: (argv: string[]) => Promise<T>, run: (argv: string[]) => Promise<T>): Promise<T | undefined> {
  let pidAnswer = "";
  try { pidAnswer = stdoutText(await exec(serverPidQuery(argv))); } catch {}
  const ending = ownServerEnding(argv, env, () => pidAnswer);
  if (!ending) return undefined;
  const result = await run(argv);
  while (ending.pending()) await new Promise((r) => setTimeout(r, OWN_SERVER_POLL_MS));
  ending.settle();
  return result;
}

/** A write reaches a server: the fleet inventory's answers for it no longer hold. */
function noteTmuxWrite(argv: string[], env: TmuxEnv): void {
  if (!tmuxCallWrites(argv)) return;
  const key = sessionServerKey(argv, env);
  if (key) fleetInventory.invalidate(key);
}

/** One server's part of a fleet listing, answered from the fleet inventory when it is a session's own server. */
function inventoryMember<T>(argv: string[], run: (argv: string[]) => Promise<T>, env: TmuxEnv): Promise<T> {
  const key = sessionServerKey(argv, env);
  if (!key || env.CODECAST_FLEET_INVENTORY === "0") return run(argv);
  const [server, cmd] = splitServerFlags(argv);
  return fleetInventory.read(key, cmd, async (c) => stdoutText(await run([...server, ...c])))
    .then((stdout) => ({ status: 0, stdout, stderr: "" }) as T);
}

export async function runTmux<T>(args: string[], env: TmuxEnv, exec: (argv: string[]) => Promise<T>, join: (results: T[]) => T): Promise<T> {
  const own = ownServerSession(args, env);
  if (own) {
    fleetInventory.invalidate(path.join(tmuxSocketDir(env), sessionSocketName(own)));
    await startSessionServer(own, args, env, exec);
    return join([]);
  }
  const run = async (argv: string[]) => {
    if (!startsTmuxServer(withoutGlobals(argv))) return exec(argv);
    await scrubQuietLeak(argv, async (a) => stdoutText(await exec(a)));
    return startTmuxGuarded(argv, exec);
  };
  const argvs = routeTmuxArgs(args, env);
  if (argvs.length === 1) {
    noteTmuxWrite(argvs[0], env);
    if (isOwnServerKill(argvs[0], env)) {
      const ended = await runEndingOwnServer(argvs[0], env, exec, run);
      if (ended !== undefined) return ended;
    }
    return run(argvs[0]);
  }
  // A fleet listing asks every server; callers asking the same one at the same
  // moment, through the same wrapper (its join shapes the answer), share it
  // rather than each paying a call per server.
  const key = JSON.stringify([tmuxSocketDir(env), env.TMUX ?? "", argvs]);
  const inFlight = fleetListingsInFlight.get(join) ?? new Map<string, Promise<unknown>>();
  fleetListingsInFlight.set(join, inFlight);
  const shared = inFlight.get(key) as Promise<T> | undefined;
  if (shared) return shared;
  const listing = runRouted(argvs, (argv) => inventoryMember(argv, run, env), join, env).finally(() => inFlight.delete(key));
  inFlight.set(key, listing);
  return listing;
}
const fleetListingsInFlight = new WeakMap<object, Map<string, Promise<unknown>>>();

function withoutGlobals(argv: string[]): string[] {
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) i += argv[i] === "-L" || argv[i] === "-S" || argv[i] === "-f" ? 2 : 1;
  return argv.slice(i);
}

const stdoutText = (r: unknown): string =>
  typeof r === "string" ? r : Buffer.isBuffer(r) ? r.toString("utf-8") : typeof (r as { stdout?: unknown } | null)?.stdout === "string" ? (r as { stdout: string }).stdout : "";

/** join for drivers whose result is the stdout text. */
export const joinText = (results: unknown[]): string => joinListings(results.map(stdoutText));

/** The tmux binary by absolute path: a launchd job's argv[0] is not looked up on PATH. */
function tmuxBinary(env: TmuxEnv): string {
  for (const dir of (env.PATH ?? ENRICHED_PATH).split(":")) {
    const candidate = path.join(dir, "tmux");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return "tmux";
}

const SESSION_SERVER_START_MS = 20_000;

type SessionServerPlan = { socket: string; socketPath: string; label: string; plistPath: string; logPath: string; argv: string[]; env: Record<string, string | undefined> };

export function sessionServerPlan(session: string, args: string[], env: TmuxEnv): SessionServerPlan {
  const socket = sessionSocketName(session);
  const dir = path.join(defaultConfigDir(), "tmux-servers");
  fs.mkdirSync(dir, { recursive: true });
  // The PATH every other tmux call runs on. The daemon's own is launchd's
  // (/usr/bin:/bin:...), which holds no tmux: a job naming a bare "tmux" fails
  // at exec with nothing in its log, and the session never answers.
  const jobEnv: TmuxEnv = { ...env, PATH: [env.PATH, ENRICHED_PATH].filter(Boolean).join(":") };
  delete jobEnv.TMUX;
  delete jobEnv.TMUX_PANE;
  return {
    socket,
    socketPath: path.join(tmuxSocketDir(env), socket),
    label: `sh.codecast.tmux.${session}`,
    plistPath: path.join(dir, `${session}.plist`),
    logPath: path.join(dir, `${session}.log`),
    argv: [tmuxBinary(jobEnv), "-L", socket, ...withoutGlobals(args)],
    env: jobEnv,
  };
}

const socketServerPids = (procs: ProcRow[], socket: string): number[] =>
  procs.filter((p) => p.command.includes(` -L ${socket} `)).map((p) => p.pid);

/**
 * Why a session could not be created in the server already on its socket:
 * none is behind it ("stale"), it is too busy to accept, or the command itself
 * failed. tmux says "no server running" for a busy server too, so a server
 * process on the socket means busy, never stale: replacing its socket would
 * strand it. A server can also be alive with its socket gone (an earlier
 * attempt replaced it), and then it refuses forever: the runner panes of four
 * runs did on 2026-10-17, and every resume of those runs failed busy. SIGUSR1
 * makes a tmux server recreate its socket, so each one on this socket is
 * asked to, and the next attempt reaches it; a server that only was busy
 * rebinds the same path.
 */
function existingServerFailure(err: unknown, socket: string, procs: () => ProcRow[]): "stale" | Error {
  const failure = tmuxNoStartFailure(stderrOf(err));
  if (failure === "other" || failure === "unsupported") return err as Error;
  const servers = socketServerPids(procs(), socket);
  if (!servers.length) return "stale";
  for (const pid of servers) try { process.kill(pid, "SIGUSR1"); } catch {}
  return new TmuxServerBusyError();
}

/**
 * Before a start over a missing socket: a server can be alive with its socket
 * file gone, and starting another beside it leaves it holding the session's
 * name with nothing able to reach it (two such servers per runner socket on
 * 2026-10-17). Ask every server on the socket to recreate it, and give them a
 * moment; when one does, the start goes to that server like any existing one.
 */
const ORPHAN_REBIND_MS = 2_000;
function orphanServers(plan: SessionServerPlan, procs: ProcRow[]): number[] {
  if (fs.existsSync(plan.socketPath)) return [];
  const servers = socketServerPids(procs, plan.socket);
  for (const pid of servers) try { process.kill(pid, "SIGUSR1"); } catch {}
  return servers;
}
function reclaimOrphanSync(plan: SessionServerPlan): void {
  if (!orphanServers(plan, snapshotProcessTable()).length) return;
  for (const until = Date.now() + ORPHAN_REBIND_MS; Date.now() < until && !fs.existsSync(plan.socketPath);) sleepSync(100);
}
async function reclaimOrphan(plan: SessionServerPlan): Promise<void> {
  if (fs.existsSync(plan.socketPath) || !orphanServers(plan, await snapshotProcessTableAsync()).length) return;
  for (const until = Date.now() + ORPHAN_REBIND_MS; Date.now() < until && !fs.existsSync(plan.socketPath);) await new Promise((r) => setTimeout(r, 100));
}

/**
 * A start that timed out leaves the server it launched, which may answer
 * later on a socket the next attempt replaces: an orphan that holds the
 * socket's name and refuses everything after. A start runs only where no
 * server was behind the socket, so every server on it now is this start's.
 */
function abandonSessionServer(plan: SessionServerPlan, procs: ProcRow[]): void {
  finishSessionServer(plan, false);
  for (const pid of socketServerPids(procs, plan.socket)) try { process.kill(pid, "SIGKILL"); } catch {}
  fs.rmSync(plan.socketPath, { force: true });
}

function startFailure(plan: SessionServerPlan): Error | null {
  let text = "";
  try { text = fs.readFileSync(plan.logPath, "utf-8").trim(); } catch {}
  if (!text) return null;
  return Object.assign(new Error(`tmux server for ${plan.socket} did not start: ${text}`), { stderr: text });
}

function finishSessionServer(plan: SessionServerPlan, ok: boolean): void {
  stopLaunchdJob(plan.label);
  fs.rmSync(plan.plistPath, { force: true });
  if (ok) dropRecordFile(plan.logPath, "logs");
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Start `session`'s own server as a launchd job running `args` (its new-session), and wait until the session answers. */
export function startSessionServerSync(session: string, args: string[], env: TmuxEnv, exec: (argv: string[]) => unknown): void {
  const plan = sessionServerPlan(session, args, env);
  const L = ["-L", plan.socket];
  reclaimOrphanSync(plan);
  if (fs.existsSync(plan.socketPath)) {
    try {
      exec([...L, "-N", ...withoutGlobals(args)]);
      return;
    } catch (err) {
      const verdict = existingServerFailure(err, plan.socket, () => snapshotProcessTable());
      if (verdict !== "stale") throw verdict;
      fs.rmSync(plan.socketPath, { force: true });
    }
  }
  dropRecordFile(plan.logPath, "logs");
  // A pane that runs its command through the wrapper (paneCommand) and exits within the first poll ends its session and
  // server before has-session can see them: its launch log's exit line says it started, and why it ended.
  const paneLog = paneLogOf(args);
  if (paneLog) dropRecordFile(paneLog, "logs");
  if (!startLaunchdJob({ label: plan.label, argv: plan.argv, plistPath: plan.plistPath, logPath: plan.logPath, env: plan.env, exportLabel: false })) {
    exec([...L, ...withoutGlobals(args)]);
    carrySessionIdsSync(L, exec);
    return;
  }
  const deadline = Date.now() + SESSION_SERVER_START_MS;
  for (;;) {
    try {
      exec([...L, "has-session", "-t", `=${session}`]);
      break;
    } catch {}
    if (paneLog && readPaneExit(paneLog)) break;
    const failure = startFailure(plan);
    if (failure || Date.now() > deadline) {
      abandonSessionServer(plan, snapshotProcessTable());
      throw failure ?? new Error(`tmux server for ${plan.socket} did not start within ${SESSION_SERVER_START_MS / 1000}s`);
    }
    sleepSync(100);
  }
  finishSessionServer(plan, true);
  carrySessionIdsSync(L, exec);
}

export async function startSessionServer(session: string, args: string[], env: TmuxEnv, exec: (argv: string[]) => Promise<unknown>): Promise<void> {
  const plan = sessionServerPlan(session, args, env);
  const L = ["-L", plan.socket];
  await reclaimOrphan(plan);
  if (fs.existsSync(plan.socketPath)) {
    try {
      await exec([...L, "-N", ...withoutGlobals(args)]);
      return;
    } catch (err) {
      const procs = await snapshotProcessTableAsync();
      const verdict = existingServerFailure(err, plan.socket, () => procs);
      if (verdict !== "stale") throw verdict;
      fs.rmSync(plan.socketPath, { force: true });
    }
  }
  dropRecordFile(plan.logPath, "logs");
  // A pane that runs its command through the wrapper (paneCommand) and exits within the first poll ends its session and
  // server before has-session can see them: its launch log's exit line says it started, and why it ended.
  const paneLog = paneLogOf(args);
  if (paneLog) dropRecordFile(paneLog, "logs");
  if (!await startLaunchdJobAsync({ label: plan.label, argv: plan.argv, plistPath: plan.plistPath, logPath: plan.logPath, env: plan.env, exportLabel: false })) {
    await exec([...L, ...withoutGlobals(args)]);
    await carrySessionIds(L, exec);
    return;
  }
  const deadline = Date.now() + SESSION_SERVER_START_MS;
  for (;;) {
    try {
      await exec([...L, "has-session", "-t", `=${session}`]);
      break;
    } catch {}
    if (paneLog && readPaneExit(paneLog)) break;
    const failure = startFailure(plan);
    if (failure || Date.now() > deadline) {
      abandonSessionServer(plan, await snapshotProcessTableAsync());
      throw failure ?? new Error(`tmux server for ${plan.socket} did not start within ${SESSION_SERVER_START_MS / 1000}s`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  finishSessionServer(plan, true);
  await carrySessionIds(L, exec);
}

// A session an agent creates from its pane lands on the agent's own server, so
// that server copies the session ids from the creating client just as the
// shared one does (ensureTmuxCarriesSessionIds in daemon.ts).
function carrySessionIdsSync(L: string[], exec: (argv: string[]) => unknown): void {
  try {
    for (const update of tmuxSessionEnvUpdates(stdoutText(exec([...L, "show-options", "-gv", "update-environment"])))) exec([...L, ...update]);
  } catch {}
}

async function carrySessionIds(L: string[], exec: (argv: string[]) => Promise<unknown>): Promise<void> {
  try {
    for (const update of tmuxSessionEnvUpdates(stdoutText(await exec([...L, "show-options", "-gv", "update-environment"])))) await exec([...L, ...update]);
  } catch {}
}

// A tmux client whose server dies mid-protocol wedges in a 100% CPU loop and
// ignores SIGTERM, so a Node `execSync` without a timeout leaves a zombie that
// outlives the parent process (and a default-SIGTERM timeout never reaps it).
// Always go through this wrapper for shell-form tmux calls.
export const DEFAULT_TMUX_TIMEOUT_MS = 5000;
export function tmuxExecSync(args: string[], opts?: { timeout?: number; encoding?: "utf-8"; stdio?: "ignore" | ["ignore", "pipe", "ignore"] }): string {
  const stdio = opts?.stdio ?? (opts?.encoding ? ["ignore", "pipe", "ignore"] as const : "ignore");
  const exec = (argv: string[], io: unknown) => execFileSync("tmux", argv, {
    timeout: opts?.timeout ?? DEFAULT_TMUX_TIMEOUT_MS,
    killSignal: "SIGKILL",
    encoding: opts?.encoding,
    stdio: io as any,
    env: { ...process.env, PATH: ENRICHED_PATH },
  });
  // The guard and the server start read the refusal off stderr, so a starter always pipes it, and so does the look at a server's environment before it opens a pane (tmuxQuietEnv.ts).
  const result = runTmuxSync(args, process.env, (argv) => exec(argv, startsTmuxServer(withoutGlobals(argv)) || withoutGlobals(argv)[0] === "show-environment" || ownServerSession(args) ? ["ignore", "pipe", "pipe"] : stdio), joinText);
  return typeof result === "string" ? result : "";
}

// Like tmuxExecSync but NEVER throws on a non-zero exit and hands back the exit
// status, so callers can probe state (has-session) or read a pane without a
// try/catch. Same wedge-proofing: a hard timeout + SIGKILL guarantees that a
// tmux client which busy-loops after its server dies is reaped instead of
// spinning at 100% CPU forever. On a timeout, spawnSync returns status:null —
// which every caller here already treats as "dead / not-ready / empty", the
// safe fallback. Route ALL raw spawnSync("tmux", …) reads through this.
export function tmuxRun(args: string[], opts?: { timeout?: number; env?: Record<string, string | undefined> }): { status: number | null; stdout: string; stderr: string } {
  const run = (argv: string[]) => {
    const r = spawnSync("tmux", argv, {
      timeout: opts?.timeout ?? DEFAULT_TMUX_TIMEOUT_MS,
      killSignal: "SIGKILL",
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: ENRICHED_PATH, ...opts?.env },
    });
    return {
      status: r.status,
      stdout: typeof r.stdout === "string" ? r.stdout : "",
      stderr: typeof r.stderr === "string" ? r.stderr : "",
    };
  };
  try {
    return runTmuxSync(args, { ...process.env, ...opts?.env }, (argv) => throwOnFailure(run(argv)), joinRuns);
  } catch (err) {
    return failedRunResult(err);
  }
}

const joinRuns = <R extends { status: number | null; stdout: string; stderr: string }>(results: R[]): R =>
  ({ status: 0, stdout: joinText(results), stderr: "" }) as R;

// The guard speaks the throwing dialect; tmuxRun and tmuxRunAsync never throw.
// A failed result is thrown as itself and handed back unchanged.
function throwOnFailure<T extends { status: number | null }>(result: T): T {
  if (result.status !== 0) throw result;
  return result;
}
function failedRunResult(err: unknown): TmuxRunResult {
  if (err && typeof err === "object" && "status" in err && "stdout" in err) return err as TmuxRunResult;
  return { status: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
}

export type TmuxRunResult = { status: number | null; stdout: string; stderr: string; code?: string; signal?: string | null; killed?: boolean };

export function isTmuxSessionMissingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; status?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown };
  if (e.killed || e.signal || typeof e.code === "string") return false;
  if (e.code !== 1 && e.status !== 1) return false;
  // "no current target": tmux 3.6 asked for a target on a server that is
  // running but holds no sessions, the usual state of the default server
  // once every agent has a tmux server of its own.
  return typeof e.stderr === "string" &&
    /can't find session|no such session|session not found|no current target|no server running on |error connecting to .+ \(No such file or directory\)/i.test(e.stderr);
}

// The promise twin of tmuxRun for callers on the daemon's event loop (the
// loopback HTTP and WebSocket paths): same contract, never throws, status
// null on a timeout kill. Node hands a non zero exit back as an error whose
// `code` is the exit status; a kill carries a signal and no numeric code.
export async function tmuxRunAsync(args: string[], opts?: { timeout?: number; env?: Record<string, string | undefined> }): Promise<TmuxRunResult> {
  try {
    return await runTmux(args, { ...process.env, ...opts?.env }, async (argv) => throwOnFailure(await tmuxRunAsyncRaw(argv, opts)), joinRuns);
  } catch (err) {
    return failedRunResult(err);
  }
}

async function tmuxRunAsyncRaw(args: string[], opts?: { timeout?: number; env?: Record<string, string | undefined> }): Promise<TmuxRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync("tmux", args, {
      timeout: opts?.timeout ?? DEFAULT_TMUX_TIMEOUT_MS,
      killSignal: "SIGKILL",
      encoding: "utf-8",
      env: { ...process.env, PATH: ENRICHED_PATH, ...opts?.env },
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; signal?: string | null; killed?: boolean };
    return {
      status: typeof e.code === "number" ? e.code : null,
      ...(typeof e.code === "string" ? { code: e.code } : {}),
      ...(e.signal !== undefined ? { signal: e.signal } : {}),
      ...(e.killed !== undefined ? { killed: e.killed } : {}),
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
}

// ── Finding the pane an agent lives in ────────────────────────────────────────
// The daemon stamps every pane it starts or resumes with `@codecast_session_id`
// (setTmuxSessionOption), and that pane is the one the web session attaches to —
// the header tmux pill, the read-only split, and message injection all address
// it. So the stamp is how anything else finds "the pane for this session".
//
// Every stamp, both times and the name in ONE tmux call: identifying a pane
// costs one exec, not one show-options per pane.
//
// The separator must be PRINTABLE. tmux sanitizes control characters in all
// format output — a tab comes back as `_`, which silently welds the
// fields into one unparseable string (and then nothing ever matches). The name
// goes LAST because it is the only field a human names, so anything unexpected
// in it can be re-joined instead of shifting the fields.
const PANE_FIELD_SEP = "|";
const PANE_LIST_FIELDS = [
  "#{@codecast_session_id}",
  "#{session_created}",
  "#{session_activity}",
  "#{@codecast_conversation_id}",
  "#{@codecast_agent_type}",
  "#{@codecast_project_path}",
  "#{session_name}",
];
export const PANE_LIST_FORMAT = PANE_LIST_FIELDS.join(PANE_FIELD_SEP);

export type CodecastPane = {
  tmux: string;
  /** From @codecast_session_id, when the pane carries it. */
  sessionId: string | null;
  /** tmux #{session_created}, unix seconds. 0 when tmux didn't report one. */
  createdSec: number;
  /** tmux #{session_activity}: the last output or input, unix seconds. 0 when unknown. */
  activitySec: number;
  conversationId: string | null;
  agentType: string | null;
  projectPath: string | null;
};

/** A user option's value, or null when it is unset. A tmux too old to expand
 *  `#{@opt}` hands the placeholder back verbatim, which is "unset" too: read as
 *  a value, a pane could be mistaken for another session's. */
function optionValue(raw: string | undefined): string | null {
  const v = (raw ?? "").trim();
  return v && !v.includes("#{") ? v : null;
}

/** Parse `tmux list-sessions -F PANE_LIST_FORMAT` output. Unset user options
 *  expand to the empty string, and an ancient tmux that doesn't expand `#{@opt}`
 *  at all just yields no stamp — so a pane goes unmatched rather than
 *  misidentified. */
export function parseCodecastPaneRows(stdout: string): CodecastPane[] {
  const fixed = PANE_LIST_FIELDS.length - 1;
  const panes: CodecastPane[] = [];
  for (const row of stdout.split("\n")) {
    if (!row.trim()) continue;
    const fields = row.split(PANE_FIELD_SEP);
    // Re-join: a separator inside the name is the name's, not a new field.
    const tmux = fields.slice(fixed).join(PANE_FIELD_SEP).trim();
    if (!tmux) continue;
    const [sessionId, created, activity, conversationId, agentType, projectPath] = fields;
    panes.push({
      tmux,
      sessionId: optionValue(sessionId),
      createdSec: Number.parseInt((created ?? "").trim(), 10) || 0,
      activitySec: Number.parseInt((activity ?? "").trim(), 10) || 0,
      conversationId: optionValue(conversationId),
      agentType: optionValue(agentType),
      projectPath: optionValue(projectPath),
    });
  }
  return panes;
}

/**
 * The pane running `sessionId`, or null.
 *
 * The stamp wins. The name is only a fallback for a pane that predates the
 * stamp (or a tmux too old to expand it), and then only for an UNSTAMPED pane —
 * one stamped for another session is another session's, whatever it is called.
 *
 * `newerThanSec` is how a restart avoids attaching to the pane it just asked the
 * daemon to kill: the resume builds a NEW pane under the same name, so "same
 * name, created before I asked" means the old one is still standing there.
 */
export function pickPaneForSession(
  panes: CodecastPane[],
  sessionId: string,
  nameSuffix: string,
  newerThanSec?: number,
): string | null {
  const fresh = (p: CodecastPane) =>
    newerThanSec === undefined || (p.createdSec > 0 && p.createdSec >= newerThanSec);
  const stamped = panes.filter((p) => p.sessionId === sessionId);
  const named = panes.filter(
    (p) => !p.sessionId && p.tmux.includes("-resume-") && p.tmux.endsWith(nameSuffix),
  );
  return (stamped.find(fresh) ?? named.find(fresh) ?? null)?.tmux ?? null;
}

/** One tmux call: every pane this machine has, name + codecast stamps. */
export function listCodecastPanes(): CodecastPane[] {
  const r = tmuxRun(["list-sessions", "-F", PANE_LIST_FORMAT]);
  // status !== 0 covers "no server running", which is simply no panes.
  if (r.status !== 0) return [];
  return parseCodecastPaneRows(r.stdout);
}

/** listCodecastPanes for callers on the daemon's event loop. */
export async function listCodecastPanesAsync(): Promise<CodecastPane[]> {
  const r = await tmuxRunAsync(["list-sessions", "-F", PANE_LIST_FORMAT]);
  if (r.status !== 0) return [];
  return parseCodecastPaneRows(r.stdout);
}

export function hasTmux(): boolean {
  if (_hasTmux === true) return true;
  if (_hasTmux === false && Date.now() - _hasTmuxCheckedAt < HAS_TMUX_RECHECK_MS) return false;
  _hasTmuxCheckedAt = Date.now();
  _hasTmux = whichBin("tmux", ENRICHED_PATH) !== null;
  return _hasTmux;
}

export function resetTmuxCache(): void {
  _hasTmux = null;
  _hasTmuxCheckedAt = 0;
}

export function tryInstallTmux(): boolean {
  const cmd = installCommandFor("tmux");
  if (!cmd) return false;

  console.log(`Installing tmux: ${cmd}`);
  const result = spawnSync("sh", ["-c", cmd], {
    stdio: "inherit",
    timeout: 120_000,
    env: { ...process.env, PATH: ENRICHED_PATH },
  });

  if (result.status === 0) {
    resetTmuxCache();
    if (hasTmux()) {
      console.log("tmux installed successfully.");
      return true;
    }
  }
  return false;
}

export function ensureTmux(): boolean {
  if (hasTmux()) return true;

  console.log("tmux is required but not installed.");

  console.log(installHintFor("tmux"));

  return false;
}
