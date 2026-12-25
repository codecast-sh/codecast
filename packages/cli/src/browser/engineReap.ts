/**
 * Reap engine browsers nobody is driving any more.
 *
 * The engine keeps one daemon and one Chrome per session and never closes
 * either on its own; a session that ends without `cast browser stop` leaves
 * both running for good. One night of agents and their tests left 217 Chrome
 * processes and a load average of 400 on the development machine. Nothing in
 * the engine will ever know that a codecast session has ended, so this has to
 * be ours: every session start looks for browsers whose owner is gone and
 * closes them, the way `killStrayChrome` guards the built-in driver.
 *
 * Ownership is read back out of the session key the engine was given (see
 * engineSession()): `env-<id>` names a harness session id that a live agent
 * process still carries in its environment, `pane-%N` a tmux pane. A key that
 * names neither (tests, `default`) is judged by idleness instead — the daemon
 * files carry the time of its last action.
 *
 * A session's tab lives in the shared managed browser, so reaping closes that
 * tab (by the target id the daemon recorded) and then the daemon. Also cleaned:
 * the daemon files a closed session leaves behind, and the whole-profile copies
 * in the system tmp dir that older engine runs made (2.4G each) once no Chrome
 * is using them.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { dropRecordFile, mayDelete } from "../workspace/recordHold.js";
import { tmuxRun } from "../tmux.js";
import { paneOwnerId } from "../tmuxRoute.js";
import {
  routedTab, baseSessionKey, engineHome, ownerOfSessionKey, engineSession, engineSessionKey, engineStateDir, findEngine, isPaneSession, isRealSession, managedPort, runEngine,
  type EngineOptions,
} from "./engine.js";
import { CdpConnection, readCdpJson, type CdpEndpoint } from "./cdp.js";
import { authorizesTeardown, type LivenessVerdict } from "@codecast/shared/contracts";
import { bridgeEndpoint } from "./bridge/host.js";
import { routedBridge, bridgeEndpointIfConfigured, engineBrowserFor } from "./bridge/real.js";
import { defaultConfigDir } from "../config/configDir.js";
import { setStage } from "./deadline.js";

/** How long a browser whose owner is `unverifiable` may sit untouched. */
export const ENGINE_IDLE_MS = 2 * 60 * 60 * 1000;
/**
 * How long any session's tab may sit undriven before it is closed, its owner
 * alive or not. A tab is a whole live page in the human's Chrome: a codecast
 * app tab left in the background holds its sync feeders open and costs a
 * sixth of a core or more for as long as it stays, and agents leave tabs
 * behind for hours while they work on other things (2026-10-09). Reopening
 * costs the agent one `cast browser open`.
 */
export const TAB_IDLE_MS = 30 * 60 * 1000;
/** Reaps on `open` and a plain `stop` are throttled to this; `start`, `stop --all` and tests force. */
const THROTTLE_MS = 5 * 60 * 1000;

export interface EngineSessionInfo {
  key: string;
  pid: number | null;
  running: boolean;
  /** Newest mtime across the session's daemon files. */
  lastSeen: number;
}

/** Every session the engine has files for, running or not. */
export function listEngineSessions(stateDir = engineStateDir()): EngineSessionInfo[] {
  const byKey = new Map<string, EngineSessionInfo>();
  let names: string[];
  try {
    names = fs.readdirSync(stateDir);
  } catch {
    return [];
  }
  for (const name of names) {
    const m = /^(.+)\.(pid|config|target|sock|stream|version|engine)$/.exec(name);
    if (!m) continue;
    const key = m[1];
    const info = byKey.get(key) ?? { key, pid: null, running: false, lastSeen: 0 };
    const full = path.join(stateDir, name);
    try {
      info.lastSeen = Math.max(info.lastSeen, fs.statSync(full).mtimeMs);
    } catch {
      /* raced with a removal */
    }
    if (m[2] === "pid") {
      let pid = NaN;
      try {
        pid = parseInt(fs.readFileSync(full, "utf-8").trim(), 10);
      } catch {
        /* raced with a removal */
      }
      if (pid > 0) {
        info.pid = pid;
        info.running = isAlive(pid);
      }
    }
    byKey.set(key, info);
  }
  return [...byKey.values()];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * How to tell whether the agent behind a session key is still around.
 *
 * Answers in the tree's one liveness vocabulary (contracts/liveness.ts): `live`
 * is positive contact, `exited` an observed absence, `unverifiable` a question
 * this machine could not answer.
 *
 * Two independent signals, either of which proves life: the daemon's session
 * registry (`~/.codecast/session-registry/<id>.json`, written by the
 * SessionStart hook with the agent's pid) names a pid that is alive, or the
 * agent's transcript (`~/.claude/projects/<slug>/<id>.jsonl`) was written
 * recently — an agent doing anything at all appends to it. Neither signal is
 * trusted to prove an EXIT: registry entries go stale when a session is resumed
 * under a new pid (seen 2026-08-15, and it cost a live agent its tab), so a
 * session that shows no sign of life is merely `unverifiable` and falls to the
 * idle rule. Tmux panes are checked against `tmux list-panes`.
 */
export interface LiveOwners {
  session(id: string): LivenessVerdict;
  panes: Set<string> | null;
}

export function sessionRegistryDir(): string {
  return path.join(defaultConfigDir(), "session-registry");
}

/**
 * Every transcript under the projects folder, by session id, from one listing of each project.
 * Looking one id up in every project costs as much as listing them all (6 to 8 s for 833 projects
 * on a loaded Mac), and a pass asks about a dozen agents or more: `stop` ran past its 90 s (ct-117506).
 */
function indexTranscripts(projectsDir: string): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  const names = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return []; // not a folder, or gone meanwhile
    }
  };
  for (const project of names(projectsDir)) {
    for (const name of names(path.join(projectsDir, project))) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      byId.set(id, [...(byId.get(id) ?? []), path.join(projectsDir, project, name)]);
    }
  }
  return byId;
}

/** Newest mtime among these files, or 0. */
function newestMtime(files: string[]): number {
  let newest = 0;
  for (const file of files) {
    try {
      newest = Math.max(newest, fs.statSync(file).mtimeMs);
    } catch {
      /* removed since the listing */
    }
  }
  return newest;
}

/** A transcript written within this window means the agent is at work. */
export const TRANSCRIPT_FRESH_MS = 30 * 60 * 1000;

export function scanLiveOwners(opts: { registryDir?: string; projectsDir?: string; now?: number } = {}): LiveOwners {
  const registryDir = opts.registryDir ?? sessionRegistryDir();
  const projectsDir = opts.projectsDir ?? path.join(os.homedir(), ".claude", "projects");
  const now = opts.now ?? Date.now();
  // Listed on the first agent the registry cannot vouch for, then shared by the rest of the pass.
  let transcripts: Map<string, string[]> | undefined;
  let panes: Set<string> | null = null;
  try {
    // Every server's panes, each named the way ownerKey names it (paneOwnerId).
    const t = tmuxRun(["list-panes", "-a", "-F", "#{pane_id}|#{socket_path}"]);
    if (t.status === 0) {
      panes = new Set();
      for (const line of t.stdout.split("\n")) {
        const [pane, socket] = line.trim().split("|");
        if (pane) panes.add(paneOwnerId(pane, path.basename(socket ?? "") || "default"));
      }
    }
  } catch {
    /* no tmux: panes stay unknowable */
  }
  return {
    panes,
    session(id: string): LivenessVerdict {
      try {
        const reg = JSON.parse(fs.readFileSync(path.join(registryDir, `${id}.json`), "utf-8"));
        const pid = Number(reg?.pid);
        if (pid > 0 && isAlive(pid)) return "live";
      } catch {
        /* no registry entry */
      }
      transcripts ??= indexTranscripts(projectsDir);
      if (now - newestMtime(transcripts.get(id) ?? []) < TRANSCRIPT_FRESH_MS) return "live";
      return "unverifiable";
    },
  };
}

/**
 * The owners as scanned, except one session the caller just watched end (the
 * daemon killed it: daemon.ts killConversationBackends). Its exit is observed,
 * not inferred, so its tabs close now rather than after the idle rule.
 */
export function withEndedSession(live: LiveOwners, sessionId: string): LiveOwners {
  return { ...live, session: (id) => (id === sessionId ? "exited" : live.session(id)) };
}

/**
 * Is the agent behind this session key still around? Mirrors engineSession():
 * the key is ownerKey() with `:` and other punctuation turned into `-`, so
 * `env:<uuid>` reads back as `env-<uuid>` and `pane:%12` as `pane-12`.
 */
export function ownerState(key: string, live: LiveOwners): LivenessVerdict {
  // A real-mode session, or a named tab, is the same agent under a longer key (engine.ts).
  key = ownerOfSessionKey(key);
  const env = /^(?:env|session)-(.+)$/.exec(key);
  if (env) return live.session(env[1]);
  const pane = /^pane-(.+)$/.exec(key);
  if (pane) {
    // A pane list we could not read says nothing; a pane list we DID read and
    // that lacks this pane is an observed exit.
    if (!live.panes) return "unverifiable";
    const flat = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "-");
    for (const p of live.panes) if (engineSessionKey(`pane:${p}`) === key || flat(p) === pane[1]) return "live";
    return "exited";
  }
  return "unverifiable";
}

/**
 * May this session lose its tab? The one place in the tree where `unverifiable`
 * buys a teardown, and it is deliberate.
 *
 * Everywhere else an unanswerable probe protects: `authorizesTeardown` alone
 * decides, so a tmux hiccup never kills a live agent. A tab reaper cannot
 * afford only that rule. Keys that name no findable owner — `default`, a test
 * key, a registry entry gone stale under a resume — are permanently
 * unverifiable, so on the strict rule their tab and daemon would live for ever;
 * one night of that left 217 Chrome processes and a load average of 400. Two
 * hours untouched is the evidence standing in for the probe we could not run.
 *
 * An owner we CAN see is never softened: `live` keeps its tab however long it
 * sits, and only idleness is added, never subtracted.
 *
 * Why: keeps the softening in one named, explained place instead of a bare
 * literal beside the reap, and liveness.guard.test.ts pins it to this shape and
 * to this one site (ct-49683).
 */
export function authorizesReap(owner: LivenessVerdict, idle: boolean): boolean {
  return authorizesTeardown(owner) || (owner === "unverifiable" && idle);
}

export interface ReapReport {
  closed: string[];
  /** Tabs closed for sitting undriven, their sessions kept (TAB_IDLE_MS). */
  idled: string[];
  killed: number;
  cleaned: string[];
  tmpDirsRemoved: number;
  skipped: boolean;
}

export interface ReapOptions {
  /** Ignore the throttle stamp. */
  force?: boolean;
  /** Never touch this session (the caller's own), in either mode: the key
   *  and its real/clone twin are both kept. */
  keep?: string | null;
  now?: number;
  idleMs?: number;
  /** Close (not reap) a tab undriven this long; see TAB_IDLE_MS. */
  tabIdleMs?: number;
  live?: LiveOwners;
  stateDir?: string;
  /** Close a session's tab and daemon; injectable for tests. */
  closeSession?: (key: string) => boolean | Promise<boolean>;
}

function stampPath(): string {
  return path.join(engineHome(), "reap.stamp");
}

export interface SessionTarget {
  targetId: string;
  /** When the daemon last (re)pinned it — the tie-break between a session's
   *  clone tab and its real-Chrome tab (watchSource.ts). */
  mtimeMs: number;
}

/** The tab a session's daemon is pinned to, from the file it keeps. */
export function sessionTarget(key: string, stateDir = engineStateDir()): SessionTarget | null {
  try {
    const file = path.join(stateDir, `${key}.target`);
    const t = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof t?.targetId !== "string") return null;
    return { targetId: t.targetId, mtimeMs: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Every tab a session has pinned, most recently pinned first: its default tab
 * and each named one (`--tab <name>`), in whichever browser. A session that
 * works through named tabs leaves its default pin on a tab long closed, so
 * "the tab this session drives" is a list to try, not one file.
 */
export function sessionPinnedTabs(candidates: string[], stateDir = engineStateDir()): string[] {
  return [...new Set(sessionPins(candidates, stateDir).map(pin => pin.targetId))];
}

export function sessionPins(candidates: string[], stateDir = engineStateDir()): Array<SessionTarget & { key: string }> {
  const owners = new Set(candidates.map(engineSessionKey));
  let names: string[];
  try {
    names = fs.readdirSync(stateDir);
  } catch {
    return [];
  }
  const pins: Array<SessionTarget & { key: string }> = [];
  for (const name of names) {
    if (!name.endsWith(".target")) continue;
    const key = name.slice(0, -".target".length);
    if (!owners.has(ownerOfSessionKey(key))) continue;
    const pin = sessionTarget(key, stateDir);
    if (pin) pins.push({ ...pin, key });
  }
  return pins.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function sessionTargetId(key: string, stateDir = engineStateDir()): string | null {
  return sessionTarget(key, stateDir)?.targetId ?? null;
}

/**
 * Where a session's tab lives, for a raw CDP call: the bridge for a `-real`
 * key (the human's Chrome), the managed browser for any other. Null when that
 * browser was never set up or is not reachable, so there is nothing to close.
 */
export async function sessionEndpoint(key: string): Promise<CdpEndpoint | null> {
  // A pane's view is the human's, in the desktop app: nothing here may close
  // it by target id, so a pane session has no endpoint to close on.
  if (isPaneSession(key)) return null;
  if (routedTab(key) && isRealSession(key)) {
    try {
      return bridgeEndpoint(await routedBridge(key), key);
    } catch {
      return null;
    }
  }
  return isRealSession(key) ? bridgeEndpointIfConfigured() : managedPort();
}

/**
 * Detach one session's engine daemon without touching its tab. `close` on an
 * attached daemon only disconnects, which is the whole of what a pane session
 * may do to the view it drove (the human owns the pane), and what a session
 * whose pane changed needs before it is re-pinned (desktopPane.ts).
 */
export function detachSessionDaemon(key: string, binary: string | null = findEngine()): boolean {
  if (!binary) return false;
  const daemon = listEngineSessions().find((session) => session.key === key && session.running);
  if (!daemon) return false;
  const env = { ...process.env, AGENT_BROWSER_SESSION: key };
  const res = spawnSync(binary, ["close"], { encoding: "utf-8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"], env });
  // `close` returns while the daemon is still on its way out: its socket is
  // gone but its pid is alive, and an engine command started in that window
  // takes the daemon for running and dials the missing socket ("Failed to
  // connect: No such file or directory"). The callers retry a verb right
  // after, so the detach is done only once the process is.
  const deadline = Date.now() + 5_000;
  while (res.status === 0 && daemon.pid && isAlive(daemon.pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return res.status === 0;
}

/** The engine options that reach a session's browser, or null when a real
 *  session's bridge is not configured or not reachable (its daemon can still
 *  be closed). */
async function engineOptionsFor(key: string): Promise<(EngineOptions & { session: string }) | null> {
  try {
    return await engineBrowserFor(key);
  } catch {
    return null;
  }
}

/**
 * Close a tab by target id, over CDP. Best effort, bounded by short timeouts,
 * and awaited by its callers: a reap that runs right before `process.exit`
 * (the `open` passthrough) would otherwise drop the close on the floor.
 */
export async function closeTargetLater(targetId: string, endpoint: CdpEndpoint | null): Promise<boolean> {
  if (!endpoint) return false;
  try {
    const conn = await CdpConnection.fromPort(endpoint, 3_000);
    try {
      await conn.send("Target.closeTarget", { targetId }, undefined, 3_000);
      return true;
    } finally {
      conn.close();
    }
  } catch {
    return false; // the browser or the tab is already gone
  }
}

/**
 * Close a tab nobody is driving, whoever owns it, and let go of its daemon.
 * The binding stays: the agent's next verb finds its tab gone and is told to
 * open it again (cliEngine.ts, tab_gone), instead of landing on a blank tab.
 * True only when a tab was still open to close, so a later pass over the same
 * binding reports nothing.
 */
export async function closeIdleTab(key: string, stateDir = engineStateDir(), binary: string | null = findEngine()): Promise<boolean> {
  if (isPaneSession(key)) return false;
  const target = sessionTargetId(key, stateDir);
  if (!target) return false;
  const endpoint = await sessionEndpoint(key);
  if (await keptTab(key, target, endpoint)) return false;
  if (listEngineSessions(stateDir).some((session) => session.key === key && session.running)) detachSessionDaemon(key, binary);
  return closeTargetLater(target, endpoint);
}

/**
 * Why the human's Chrome must keep this tab open, from the extension's own
 * word on it (background.js keepReason, the `keep` field of the bridge's tab
 * list): a handoff waiting on the human, a tab they lent, pinned or dragged
 * out of the Cast group, a tab playing sound. The extension's idle cleanup
 * follows the same rule, so neither side closes what the other keeps. Only a
 * real session's tab has one; a listing that fails keeps nothing back.
 */
export async function keptTab(key: string, targetId: string, endpoint: CdpEndpoint | null): Promise<string | null> {
  if (!endpoint || !isRealSession(key)) return null;
  try {
    const tabs = await readCdpJson<Array<{ id: string; keep?: string }>>(endpoint, "/json/list", 5_000);
    return tabs.find((t) => t.id === targetId)?.keep ?? null;
  } catch {
    return null;
  }
}

/**
 * Close one session's tab in the shared browser and detach its daemon. `close`
 * on an attached daemon only disconnects, so the tab is closed explicitly first
 * — through the daemon when it is alive (it knows its tab), by target id when
 * it is not. `binary` is the engine to drive the daemon with; null means no
 * engine, so the tab is closed by target id alone (tests inject that).
 */
export async function closeSessionTab(key: string, binary: string | null = findEngine()): Promise<boolean> {
  if (isPaneSession(key)) return detachSessionDaemon(key, binary);
  const target = sessionTargetId(key);
  if (!target) return false;
  const browser = await engineOptionsFor(key);
  let ok = false;
  if (binary && browser && listEngineSessions().some((session) => session.key === key && session.running)) {
    const env = { ...process.env, AGENT_BROWSER_SESSION: key };
    const closedTab = runEngine(["tab", "close"], { ...browser, timeoutMs: 15_000 });
    if (closedTab.status !== 0) await closeTargetLater(target, await sessionEndpoint(key));
    const res = spawnSync(binary, ["close"], { encoding: "utf-8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"], env });
    ok = res.status === 0;
  } else {
    await closeTargetLater(target, await sessionEndpoint(key));
  }
  return ok;
}

/** Chrome browser processes (not helpers) whose user-data-dir matches. */
function chromePids(userDataDirs: Set<string>): Array<{ pid: number; dir: string }> {
  const out: Array<{ pid: number; dir: string }> = [];
  try {
    const ps = spawnSync("ps", ["ax", "-o", "pid=,command="], { encoding: "utf-8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
    for (const line of ((ps.stdout as string) ?? "").split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m || /\s--type=/.test(m[2])) continue;
      const dir = /--user-data-dir=(\S+)/.exec(m[2])?.[1];
      if (dir && userDataDirs.has(dir)) out.push({ pid: parseInt(m[1], 10), dir });
    }
  } catch {
    /* ps unavailable */
  }
  return out;
}

/**
 * Close every engine browser whose owner is gone (or, when the owner cannot be
 * known, that has been idle past `idleMs`), then sweep the debris. Safe to call
 * on every start: it is throttled, and it never touches `keep`.
 */
export async function reapEngineOrphans(opts: ReapOptions = {}): Promise<ReapReport> {
  const report: ReapReport = { closed: [], idled: [], killed: 0, cleaned: [], tmpDirsRemoved: 0, skipped: false };
  const now = opts.now ?? Date.now();
  if (!opts.force) {
    try {
      if (now - fs.statSync(stampPath()).mtimeMs < THROTTLE_MS) {
        report.skipped = true;
        return report;
      }
    } catch {
      /* no stamp yet */
    }
  }
  setStage("closing tabs that ended sessions left open");
  try {
    fs.mkdirSync(engineHome(), { recursive: true });
    fs.writeFileSync(stampPath(), String(now));
  } catch {
    /* unwritable home: reap anyway */
  }

  const stateDir = opts.stateDir ?? engineStateDir();
  const idleMs = opts.idleMs ?? ENGINE_IDLE_MS;
  const tabIdleMs = opts.tabIdleMs ?? TAB_IDLE_MS;
  const keep = opts.keep === undefined ? engineSession() : opts.keep;
  const sessions = listEngineSessions(stateDir);
  const live = opts.live ?? scanLiveOwners();
  const close = opts.closeSession ?? closeSessionTab;

  const killSurvivor = (s: EngineSessionInfo) => {
    if (!s.pid || !isAlive(s.pid)) return;
    try {
      process.kill(s.pid, "SIGKILL");
      report.killed++;
    } catch {
      /* already gone */
    }
  };

  const gone = new Set<string>();
  const offline = new Set<string>();
  for (const s of sessions) {
    // The caller's own session, in BOTH modes: its real and clone twins are
    // one agent under two keys (engine.ts), and `stop` in one mode must not
    // reap the tab the same agent holds in the other.
    if (keep && baseSessionKey(s.key) === baseSessionKey(keep)) continue;
    const owner = ownerState(s.key, live);
    const idle = now - s.lastSeen > idleMs;
    if (!authorizesReap(owner, idle)) {
      if (now - s.lastSeen > tabIdleMs && (await closeIdleTab(s.key, stateDir))) report.idled.push(s.key);
      continue;
    }
    // A tab the human kept (keptTab) outlives its session: only the daemon goes.
    const target = sessionTargetId(s.key, stateDir);
    const endpoint = target ? await sessionEndpoint(s.key) : null;
    // Its machine is offline: the daemon goes now, and the binding stays so a
    // pass after the machine is back can close the tab.
    if (target && routedTab(s.key) && !endpoint) {
      if (s.running) {
        detachSessionDaemon(s.key);
        killSurvivor(s);
      }
      offline.add(s.key);
      continue;
    }
    if (target && (await keptTab(s.key, target, endpoint))) {
      if (s.running) detachSessionDaemon(s.key);
      gone.add(s.key);
      continue;
    }
    if (s.running) {
      await close(s.key);
      report.closed.push(s.key);
      killSurvivor(s);
    } else {
      // The daemon died but its tab may still be open in the shared browser.
      // Counted like any other close: a tab that vanished from the human's
      // Chrome must show up in the summary the caller prints.
      if (target && (await closeTargetLater(target, endpoint))) report.closed.push(s.key);
    }
    gone.add(s.key);
  }

  // Daemon files for sessions that are gone, all but the binding of an offline one.
  for (const key of [...gone, ...offline]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(stateDir).filter((n) => n.startsWith(`${key}.`) && !(offline.has(key) && n === `${key}.target`));
    } catch {
      /* raced */
    }
    // What the daemon needed to run goes; the rest is the session's, kept aside on a held machine.
    for (const n of names) {
      if (/\.(?:sock|pid|port|lock)$/.test(n)) fs.rmSync(path.join(stateDir, n), { force: true });
      else dropRecordFile(path.join(stateDir, n), "browser");
    }
    dropRecordFile(path.join(engineHome(), "sessions", key), "browser");
    if (gone.has(key)) report.cleaned.push(key);
  }

  // Whole-profile copies that older engine runs left in the tmp dir (2.4G
  // each), once no Chrome is using them. Browsers themselves are never killed
  // here: this reaps tabs and per-session daemons, nothing more.
  try {
    const tmp = os.tmpdir();
    const copies = fs.readdirSync(tmp).filter((n) => n.startsWith("agent-browser-profile-")).map((n) => path.join(tmp, n)).filter(mayDelete);
    if (copies.length) {
      const inUse = new Set(chromePids(new Set(copies)).map((c) => c.dir));
      for (const dir of copies) {
        if (inUse.has(dir)) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        report.tmpDirsRemoved++;
      }
    }
  } catch {
    /* tmp unreadable */
  }
  return report;
}

/** One line for the human, or null when there was nothing to do. */
export function describeReap(r: ReapReport): string | null {
  const parts: string[] = [];
  const n = r.closed.length;
  if (n) parts.push(`closed ${n} abandoned tab${n === 1 ? "" : "s"}${r.killed ? ` (${r.killed} daemons by force)` : ""}`);
  if (r.idled.length) parts.push(`closed ${r.idled.length} tab${r.idled.length === 1 ? "" : "s"} idle over ${TAB_IDLE_MS / 60_000} minutes`);
  if (r.tmpDirsRemoved) parts.push(`removed ${r.tmpDirsRemoved} stale profile cop${r.tmpDirsRemoved === 1 ? "y" : "ies"}`);
  return parts.length ? parts.join(", ") : null;
}
