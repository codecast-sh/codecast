/**
 * The Messages service on this Mac: the computer helper in `--messages-service`
 * mode, which runs the downloaded imsg (fetch.ts) as `imsg serve` on codecast's own socket (socket.ts, never imsg's shared ~/.imsg/service.sock) with
 * the helper's Full Disk Access and Automation grants (ct-105992,
 * docs/proposals/personal-integrations-imsg-spike.md).
 *
 * The helper is started the way `cast computer` starts it (computer/client.ts):
 * disclaimed through `cast _disclaimed --`, so the grants are charged to
 * `sh.codecast.computer` and to nothing else, or through `open -n` when this
 * process sits outside the desktop session. It holds its own single-instance
 * lock, supervises imsg with backoff, and restarts it when Full Disk Access
 * turns on; this file only starts it, notices a stale one from an older
 * release, and stops it.
 *
 * Grants are reported from the service's own health() answer, which is the
 * helper's view. Nothing here probes a grant from this process: the CLI's
 * own access says nothing about the helper's, and asking the wrong process
 * is how a prompt appears that nobody asked for.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { mayDelete, numberLog } from "../workspace/recordHold.js";
import { connectOurMessages, messagesSocketPath, MESSAGES_SOCKET_ENV, PeerRefused, type OurMessagesOptions } from "./socket.js";
import { atomicWriteFile } from "../atomicWrite.js";
import { resolveCastInvocation } from "../castInvocation.js";
import { getVersion } from "../cliVersion.js";
import { acquireFileLock } from "../lockFile.js";
import { spawnSync } from "../proc.js";
import { isPidAlive } from "../workspace/chrome.js";
import { launchesThroughOpen, noDesktopSessionReason, runOpen } from "../computer/desktopSession.js";
import { computerHome, materializeHelperApp, withPrepareLock } from "../computer/helperApp.js";
import { spawnObserved } from "../computer/launchObserver.js";
import { stampComputerRaise } from "../computer/instance.js";
import { closePermissionSettings } from "../computer/permissions.js";
import { ensureImsgWriteToken, imsgWriteTokenPath } from "./writeToken.js";
import { ensureImsgBinary, imsgDownloaded, type ImsgFetchResult } from "./fetch.js";
import { messagesEnabled, readImsgSettings, writeImsgSettings, imsgSettingsPath } from "./settings.js";

/** The bundle id TCC knows the helper by; the service's health() names it as its client. */
export const MESSAGES_SERVICE_CLIENT = "sh.codecast.computer";
export const MESSAGES_SERVICE_FLAG = "--messages-service";
/** A log that grows past this is started over at the next launch. */
const LOG_LIMIT_BYTES = 1024 * 1024;

export interface MessagesServiceState {
  pid: number;
  /** The CLI release that started it; another release restarts it. */
  version: string;
  appPath: string;
  socketPath: string;
  startedAt: number;
}

export type EnsureResult = { ok: true; socketPath: string; pid: number | null; started: boolean } | { ok: false; reason: string; /** Messages is simply off here: nothing to report. */ off?: boolean };

export interface HelperBundle {
  appPath: string;
  executablePath: string;
}

export interface ServiceDeps {
  settingsFile?: string;
  version?: string;
  /** The installed helper; the default materializes the embedded one. */
  helper?: () => HelperBundle;
  /** `direct` runs the executable as a plain child: tests only, since its grants would be charged to this process. */
  route?: "disclaimed" | "open" | "direct";
  /** Whether a pid is a running messages service. */
  isService?: (pid: number) => boolean;
  /** How long to wait for a stopped service to exit. */
  stopWaitMs?: number;
  /** The downloaded imsg the helper will run; the default fetches the pinned build (fetch.ts). */
  imsg?: () => Promise<ImsgFetchResult>;
  /** Whether the pinned imsg is on disk, unchecked; the default looks (fetch.ts). */
  imsgOnDisk?: () => boolean;
  log?: (line: string) => void;
}

export const messagesServiceStatePath = (): string => path.join(computerHome(), "messages-service.json");
export const messagesServiceLogPath = (): string => path.join(computerHome(), "messages-service.log");

export function readServiceState(file = messagesServiceStatePath()): MessagesServiceState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MessagesServiceState>;
    if (typeof raw.pid !== "number" || raw.pid <= 0 || typeof raw.version !== "string") return null;
    return {
      pid: raw.pid,
      version: raw.version,
      appPath: typeof raw.appPath === "string" ? raw.appPath : "",
      // Older casts recorded imsg's shared socket; codecast only ever talks to its own.
      socketPath: messagesSocketPath(),
      startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeServiceState(state: MessagesServiceState): void {
  fs.mkdirSync(computerHome(), { recursive: true, mode: 0o700 });
  atomicWriteFile(messagesServiceStatePath(), JSON.stringify(state, null, 2), { mode: 0o600 });
}

function clearServiceState(): void {
  fs.rmSync(messagesServiceStatePath(), { force: true });
}

/** A pid is ours only while its command line is the helper in service mode; a reused pid is not. */
export function isMessagesServicePid(pid: number): boolean {
  if (!isPidAlive(pid)) return false;
  const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5_000 });
  return ps.status === 0 && (ps.stdout ?? "").includes(MESSAGES_SERVICE_FLAG);
}

/** Running services found by command line, for a service whose state file is gone. */
function servicePids(): number[] {
  const out = spawnSync("/usr/bin/pgrep", ["-f", "--", `codecast-computer ${MESSAGES_SERVICE_FLAG}`], { encoding: "utf8", timeout: 5_000 });
  return (out.stdout ?? "")
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => pid > 0 && pid !== process.pid);
}

function defaultHelper(version: string): HelperBundle {
  const { appPath, executablePath } = materializeHelperApp({ version });
  return { appPath, executablePath };
}

/** Start a log past its limit over, or on a held machine keep it as a numbered copy. */
export function trimLog(file: string): void {
  try {
    if (fs.statSync(file).size <= LOG_LIMIT_BYTES) return;
    if (mayDelete(file)) fs.truncateSync(file, 0);
    else numberLog(file);
  } catch {
    /* no log yet */
  }
}

async function waitForExit(pids: number[], ms: number, alive: (pid: number) => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  for (const pid of pids.filter(alive)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

/**
 * Start the messages service unless it runs, and return its socket. A no-op
 * that says why when Messages is off on this Mac, off macOS, or with no
 * desktop session. A service started by another CLI release is replaced, so
 * an update reaches the running imsg.
 */
export async function ensureMessagesService(deps: ServiceDeps = {}): Promise<EnsureResult> {
  const settingsFile = deps.settingsFile ?? imsgSettingsPath();
  if (process.platform !== "darwin") return { ok: false, off: true, reason: "Messages runs on a Mac; this is " + process.platform };
  if (!messagesEnabled(settingsFile)) return { ok: false, off: true, reason: "Messages is off on this Mac (cast imsg enable turns it on)" };
  const noDesktop = deps.route === "direct" ? null : noDesktopSessionReason();
  if (noDesktop) return { ok: false, reason: noDesktop };
  const version = deps.version ?? getVersion();
  const isService = deps.isService ?? isMessagesServicePid;
  // The daemon asks every minute. A running service of this release already
  // passed the checks below, and they read a 188 MB file: leave it alone.
  const running = readServiceState();
  if (running && running.version === version && (deps.imsgOnDisk ?? imsgDownloaded)() && isService(running.pid)) {
    return { ok: true, socketPath: running.socketPath, pid: running.pid, started: false };
  }
  // Before the start lock: a first download takes a while, and only here, with
  // Messages on, on this Mac's desktop, is imsg ever fetched.
  const imsg = await (deps.imsg ?? (() => ensureImsgBinary({ log: deps.log })))();
  if (!imsg.ok) return { ok: false, reason: imsg.reason };

  const release = await acquireFileLock(path.join(computerHome(), "messages-start.lock"), { waitMs: 30_000, describe: "the Messages service" });
  try {
    const state = readServiceState();
    if (state && isService(state.pid)) {
      if (state.version === version) return { ok: true, socketPath: state.socketPath, pid: state.pid, started: false };
      await stopPids([state.pid], deps);
    }

    let helper: HelperBundle;
    try {
      helper = deps.helper ? deps.helper() : await withPrepareLock(() => defaultHelper(version));
    } catch (error) {
      return { ok: false, reason: `the computer helper is not available: ${(error as Error).message}` };
    }

    const socketPath = messagesSocketPath();
    const logFile = messagesServiceLogPath();
    fs.mkdirSync(computerHome(), { recursive: true, mode: 0o700 });
    trimLog(logFile);
    const route = deps.route ?? (launchesThroughOpen() ? "open" : "disclaimed");
    // Only the service's starter and the CLI hold this; imsg serve sends for nobody else (writeToken.ts).
    // The helper reads it from the 0600 file, so the secret never shows on a command line (ps).
    ensureImsgWriteToken();
    const tokenFile = imsgWriteTokenPath();
    let pid: number | null = null;
    if (route === "open") {
      runOpen(["--env", `IMSG_WRITE_TOKEN_FILE=${tokenFile}`, "--env", `${MESSAGES_SOCKET_ENV}=${socketPath}`, "-n", helper.appPath, "--args", MESSAGES_SERVICE_FLAG], "start the Messages service");
      // `open` hands the bundle to LaunchServices and exits; find the helper it started.
      const deadline = Date.now() + 5_000;
      while (pid === null && Date.now() < deadline) {
        pid = servicePids()[0] ?? null;
        if (pid === null) await new Promise((r) => setTimeout(r, 100));
      }
    } else {
      const cast = resolveCastInvocation();
      const [cmd, args] =
        route === "direct"
          ? [helper.executablePath, [MESSAGES_SERVICE_FLAG]]
          : [cast.cmd, [...cast.prefixArgs, "_disclaimed", "--", helper.executablePath, MESSAGES_SERVICE_FLAG]];
      const launch = spawnObserved(cmd, args, logFile, { IMSG_WRITE_TOKEN_FILE: tokenFile, [MESSAGES_SOCKET_ENV]: socketPath });
      // The helper exits at once when its lock is held; a
      // second is long enough to tell that from a service that runs.
      await new Promise((r) => setTimeout(r, 1_000));
      const died = launch.exitReason();
      launch.cleanup();
      if (died) {
        const running = servicePids()[0];
        if (running) pid = running;
        else return { ok: false, reason: `the Messages service ${launch.explain() || died}` };
      } else {
        pid = launch.child.pid ?? null;
      }
    }
    if (pid) writeServiceState({ pid, version, appPath: helper.appPath, socketPath, startedAt: Date.now() });
    return { ok: true, socketPath, pid, started: true };
  } finally {
    release();
  }
}

/**
 * The daemon's duty: check the service 20s after boot and every minute after,
 * starting it again when it died or an update replaced the CLI. Logs only when
 * what it would say changes, and nothing while Messages is off.
 */
export function keepMessagesServiceUp(o: { log: (line: string) => void; logError: (what: string, err: Error) => void; firstTickMs?: number; everyMs?: number; deps?: ServiceDeps }): () => void {
  let last = "";
  let checking = false;
  const tick = () => {
    // A download or a slow check outlasts the interval; the next tick asks again.
    if (checking) return;
    checking = true;
    void ensureMessagesService({ log: o.log, ...o.deps })
      .then((r) => {
        const note = r.ok ? (r.started ? `started (pid ${r.pid ?? "?"})` : "") : r.off ? "" : `not running: ${r.reason}`;
        if (note && note !== last) o.log(`[IMSG] messages service ${note}`);
        last = r.ok ? "" : note;
      })
      .catch((err) => o.logError("[IMSG] messages service check failed", err as Error))
      .finally(() => void (checking = false));
  };
  const first = setTimeout(tick, o.firstTickMs ?? 20_000);
  const every = setInterval(tick, o.everyMs ?? 60_000);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}

async function stopPids(pids: number[], deps: ServiceDeps): Promise<void> {
  const isService = deps.isService ?? isMessagesServicePid;
  const ours = pids.filter(isService);
  for (const pid of ours) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* gone */
    }
  }
  await waitForExit(ours, deps.stopWaitMs ?? 6_000, isPidAlive);
}

/** Stop the service, whether or not its state file survived. */
export async function stopMessagesService(deps: ServiceDeps = {}): Promise<number> {
  const state = readServiceState();
  const pids = [...new Set([...(state ? [state.pid] : []), ...(process.platform === "darwin" ? servicePids() : [])])];
  await stopPids(pids, deps);
  clearServiceState();
  return pids.length;
}

export type GrantState = "granted" | "off" | "ask" | "unknown";

export interface MessagesStatus {
  enabled: boolean;
  service: EnsureResult;
  /** Read from the service's health(); unknown while it does not answer, or while another app's imsg answers instead. */
  fullDiskAccess: GrantState;
  automation: GrantState;
  /** Who answered on the socket, when it was not this helper (Averil's imsg, say). */
  servedBy?: string;
  /** Why codecast refused what answers its socket (not codecast's signed imsg). */
  peerProblem?: string;
  setupOpened: boolean;
}

/** The helper's own view of its grants, through the service. Waits a little for a service that just started. */
export async function readGrants(socketPath: string, waitMs = 5_000, peer: Pick<OurMessagesOptions, "verifyPeer" | "peerPid"> = {}): Promise<Pick<MessagesStatus, "fullDiskAccess" | "automation" | "servedBy" | "peerProblem">> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const client = await connectOurMessages({ socketPath, timeoutMs: 1_000, requestTimeoutMs: 10_000, ...peer });
      try {
        const health = await client.health();
        const servedBy = health.client && health.client !== MESSAGES_SERVICE_CLIENT ? health.client : undefined;
        // Another app's imsg on the socket answers with that app's grants, never codecast computer's: report ours as unknown.
        if (servedBy) return { fullDiskAccess: "unknown", automation: "unknown", servedBy };
        return { fullDiskAccess: health.archive.ok ? "granted" : "off", automation: health.automation };
      } finally {
        client.close();
      }
    } catch (error) {
      // Something other than codecast's imsg on our socket: its grants are not ours, and nothing is read through it.
      if (error instanceof PeerRefused) return { fullDiskAccess: "unknown", automation: "unknown", peerProblem: error.message };
      if (Date.now() >= deadline) return { fullDiskAccess: "unknown", automation: "unknown" };
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const GRANT_WORDS: Record<GrantState, string> = {
  granted: "granted",
  off: "not granted",
  ask: "not asked yet",
  unknown: "unknown",
};

export function formatMessagesStatus(status: MessagesStatus): string[] {
  if (!status.enabled) return ["Messages is off on this Mac. The service is stopped; grants you gave stay in System Settings until you remove them there."];
  const lines = ["Messages is on for this Mac."];
  if (!status.service.ok) {
    lines.push(`The Messages service is not running: ${status.service.reason}`);
    return lines;
  }
  lines.push(`Service: ${status.service.socketPath}${status.service.pid ? ` (pid ${status.service.pid})` : ""}`);
  if (status.peerProblem) lines.push(status.peerProblem);
  if (status.servedBy) lines.push(`That socket is answered by ${status.servedBy}, not codecast computer; codecast's service waits until it stops.`);
  const word = (g: GrantState) => (status.servedBy && g === "unknown" ? `unknown while ${status.servedBy} answers` : GRANT_WORDS[g]);
  lines.push(`Full Disk Access (read your messages): ${word(status.fullDiskAccess)}`);
  lines.push(`Automation for Messages (send): ${word(status.automation)}`);
  if (status.fullDiskAccess !== "granted") lines.push("Turn on codecast computer under System Settings > Privacy & Security > Full Disk Access.");
  if (status.automation !== "granted") lines.push("Press Allow in the codecast computer setup window to let it send through Messages.");
  if (status.setupOpened) lines.push("The codecast computer setup window is open with both rows.");
  return lines;
}

export interface EnableOptions extends ServiceDeps {
  print?: (line: string) => void;
  /** Open the helper's setup window when a grant is missing (default true). */
  openSetup?: boolean;
  /** Opens the window; the default goes through LaunchServices like `cast computer permissions --open-settings`. */
  openWindow?: (appPath: string) => Promise<void> | void;
  grantWaitMs?: number;
  /** The peer check on codecast's socket (socket.ts); tests stand in for codesign. */
  peer?: Pick<OurMessagesOptions, "verifyPeer" | "peerPid">;
}

async function defaultOpenWindow(appPath: string): Promise<void> {
  closePermissionSettings();
  await stampComputerRaise();
  runOpen(["-n", appPath, "--args", "--permission", "messages"], "open the Messages setup window");
}

/** `cast imsg enable`: turn Messages on for this Mac, start the service, open setup for what is missing, and say where each grant stands. */
export async function enableMessages(opts: EnableOptions = {}): Promise<MessagesStatus> {
  const settingsFile = opts.settingsFile ?? imsgSettingsPath();
  const prior = readImsgSettings(settingsFile);
  writeImsgSettings({ enabled: true, enabledAt: prior.enabled && prior.enabledAt ? prior.enabledAt : Date.now() }, settingsFile);
  const service = await ensureMessagesService(opts);
  const grants = service.ok ? await readGrants(service.socketPath, opts.grantWaitMs, opts.peer) : { fullDiskAccess: "unknown" as const, automation: "unknown" as const };
  let setupOpened = false;
  if (service.ok && opts.openSetup !== false && (grants.fullDiskAccess !== "granted" || grants.automation !== "granted")) {
    const appPath = readServiceState()?.appPath;
    if (appPath) {
      try {
        await (opts.openWindow ?? defaultOpenWindow)(appPath);
        setupOpened = true;
      } catch {
        /* the printed lines say what to turn on */
      }
    }
  }
  const status: MessagesStatus = { enabled: true, service, ...grants, setupOpened };
  for (const line of formatMessagesStatus(status)) (opts.print ?? console.log)(line);
  return status;
}

/** `cast imsg disable`: turn Messages off for this Mac and stop the service. Grants stay in System Settings. */
export async function disableMessages(opts: Pick<EnableOptions, "print" | "settingsFile" | "isService" | "stopWaitMs"> = {}): Promise<MessagesStatus> {
  const settingsFile = opts.settingsFile ?? imsgSettingsPath();
  writeImsgSettings({ enabled: false }, settingsFile);
  await stopMessagesService(opts);
  const status: MessagesStatus = { enabled: false, service: { ok: false, reason: "Messages is off on this Mac" }, fullDiskAccess: "unknown", automation: "unknown", setupOpened: false };
  for (const line of formatMessagesStatus(status)) (opts.print ?? console.log)(line);
  return status;
}
