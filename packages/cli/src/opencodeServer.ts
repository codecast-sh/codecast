// OpenCode's optional RICH transport — a daemon-owned `opencode serve` sidecar
// reached over HTTP + SSE. This is to opencode what codexAppServer.ts is to codex:
// an opt-in richer channel that ADDS to the plain path, never replaces it. When no
// server is attachable the wave-3 DB-polling path (OpencodeStorageWatcher) keeps
// working unchanged — every capability here degrades away cleanly.
//
// What this sidecar can and cannot do was settled by live investigation against
// opencode 1.18.3 (recorded on ct-39079). The two facts that shape the design:
//
//   1. opencode's SQLite store (~/.local/share/opencode/opencode.db) is SHARED by
//      every opencode process. So DB-backed API calls — most importantly
//      POST /session/{id}/fork — act on ANY session by id, regardless of which
//      process created it. Verified: forking a session created by a different
//      process minted a real `ses_*` id with its messages copied.
//
//   2. opencode's live event bus (GET /event, Server-Sent Events) is PER-PROCESS.
//      A standalone `opencode serve` NEVER receives events for a session driven by
//      a different opencode process (TUI / `opencode run`), even in the same project
//      — verified: a full turn driven through a second serve instance was invisible
//      on the first instance's /event stream though it persisted to the shared DB.
//      A normally-launched TUI also exposes no discoverable server of its own.
//
// The consequence: this transport's FORK helper works for any codecast opencode
// session (they all live in the shared DB), while its SSE stream accelerates STATE
// only for sessions DRIVEN THROUGH THIS SERVER (created + prompted via the API).
// It does not — and cannot — accelerate a tmux-TUI session's state; the DB watcher
// stays authoritative for those. Callers gate on the registry capabilities
// (`forkApi`, `liveEvents`) accordingly.
//
// The DB path stays authoritative for transcript CONTENT in every case: this module
// never syncs message bodies. SSE carries STATE (working / idle / permission) only.
//
// OpenCode 2.x serves a different HTTP API (under /api, answers wrapped in {data}, other
// events). Once per started server the sidecar asks which one it got, and every call goes
// through that dialect (opencodeServerDialect.ts, loaded then, off the daemon's boot graph).
// Callers here never branch on it.

import { parseSseStream, readSse, type SseFrame } from "./sse.js";
import { EventEmitter } from "events";
import { spawn, type ChildProcess } from "./proc.js";
import * as readline from "readline";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { randomBytes } from "crypto";
import type { OpencodeCall, OpencodeDialect, ReadOpencodeVersion } from "./opencodeServerDialect.js";
import type { OpencodeSql } from "./opencodeStorageQuery.js";

/** Coarse work-state the daemon's `sendAgentStatus` understands. The SSE stream is
 *  mapped down to this; content deltas are ignored (the DB path owns content). */
export type OpencodeWorkState = "working" | "idle" | "permission_blocked";

/** One decoded SSE event off `GET /event`: `{ id, type, properties }`. */
export interface OpencodeRawEvent {
  id?: string;
  type: string;
  /** 1.x carries an event's fields here. */
  properties?: Record<string, unknown>;
  /** 2.x carries them here. */
  data?: Record<string, unknown>;
}

/** A raw event enriched with the session it concerns and, when the event is
 *  state-bearing, the work-state it implies. Content-only events (message.part.*)
 *  carry a sessionId but no workState. */
export interface OpencodeServerEvent {
  type: string;
  sessionId?: string;
  workState?: OpencodeWorkState;
  raw: OpencodeRawEvent;
}

/** opencode session object (the fields we use), returned by create/fork/list. */
export interface OpencodeApiSession {
  id: string;
  title?: string;
  directory?: string;
  projectID?: string;
  parentID?: string;
  slug?: string;
}

export interface OpencodeForkOptions {
  /** Fork before a specific message: the fork keeps everything strictly before it. Omit to fork at the tip. */
  messageID?: string;
  /** Override the forked session's working directory (defaults to the parent's). */
  directory?: string;
}

export interface OpencodeServerOptions {
  log: (msg: string) => void;
  /** TCP port to bind. 0 / undefined → bind an OS-chosen port and self-discover it
   *  from the server's announce line (race-free, no pre-bind probe). */
  port?: number;
  hostname?: string;
  /** Directory the sidecar runs in — sets its project scope (git root, or "global"
   *  for a non-git dir). Fork/list see the sessions of THIS project. */
  cwd?: string;
  opencodeBinary?: string;
  /** Injectable for tests. Defaults to child_process.spawn. */
  spawnFn?: typeof spawn;
  /** Injectable for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** How long to wait for the server to answer /global/health before giving up on
   *  a spawn attempt. */
  healthTimeoutMs?: number;
  /** Stop the sidecar after this many ms with no fork activity, so a sidecar
   *  lives for one fork burst rather than forever after the first fork.
   *  0 disables the timeout. */
  idleTimeoutMs?: number;
  /** Injectable for tests: loads the dialect module. Defaults to a dynamic import of it. */
  loadDialect?: () => Promise<typeof import("./opencodeServerDialect.js")>;
  /** Injectable for tests: `opencode --version` stdout, or null. A server built with a fake `spawnFn` has no real
   *  binary to ask, so by default it asks nothing and starts as it always did. */
  readVersion?: ReadOpencodeVersion;
  /** Injectable for tests: the OpenCode store (read only) a fork is checked against, or null when it cannot be read.
   *  Defaults to the machine's store. A server built with a fake `spawnFn` has no real store to ask, so by default it
   *  skips the check and forks as it always did. */
  openStore?: () => Promise<(OpencodeSql & { close?: () => void }) | null>;
}

const OPENCODE_USERNAME = "opencode";

/** The machine's OpenCode store, read only: the one the sidecar's own server writes. */
async function openMachineStore(): Promise<(OpencodeSql & { close?: () => void }) | null> {
  const [{ opencodeDbPath }, { openOpencodeDb }] = await Promise.all([import("./opencodeStorage.js"), import("./opencodeStorageQuery.js")]);
  return openOpencodeDb(opencodeDbPath());
}

// ── Pure helpers (unit-tested with fixtures) ──────────────────────────────────

const LISTENING_RE = /listening on\s+https?:\/\/[^\s:]+:(\d+)/i;

/** Parse the port opencode announces at boot, e.g.
 *  "opencode server listening on http://127.0.0.1:41968" → 41968. null if absent. */
export function parseListeningPort(line: string): number | null {
  const m = LISTENING_RE.exec(line);
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 ? port : null;
}

/**
 * Split a growing SSE buffer into complete opencode events: each frame's data
 * JSON-parsed, frames that are not `{type}` objects dropped (never thrown).
 * Returns the unconsumed tail to carry into the next chunk.
 */
export function parseSseFrames(buffer: string): { events: OpencodeRawEvent[]; rest: string } {
  const { frames, rest } = parseSseStream(buffer);
  return { events: frames.map(opencodeEvent).filter((e): e is OpencodeRawEvent => e !== null), rest };
}

/** One frame's opencode event: its data JSON-parsed, or null for anything that is not a `{type}` object. */
function opencodeEvent(frame: SseFrame): OpencodeRawEvent | null {
  if (!frame.data.trim()) return null;
  try {
    const obj = JSON.parse(frame.data) as OpencodeRawEvent;
    return obj && typeof obj.type === "string" ? obj : null;
  } catch {
    return null; // partial/garbage payload
  }
}

function propSessionId(raw: OpencodeRawEvent): string | undefined {
  const sid = raw.properties?.sessionID;
  return typeof sid === "string" ? sid : undefined;
}

/**
 * Map a raw opencode event to the typed shape the daemon consumes, deriving a
 * work-state for the state-bearing events only. Everything else passes through with
 * its sessionId so callers can observe activity without changing state:
 *
 *   session.status  → status.type "idle" → idle;  anything else (busy/retry) → working
 *   session.idle    → idle  (turn complete)
 *   session.error   → idle  (turn ended in failure; the agent is no longer working)
 *   permission.asked / permission.v2.asked   → permission_blocked
 *   permission.replied / permission.v2.replied → working (resumed)
 *   message.* / session.created / session.updated → no workState (content/metadata)
 */
export function mapOpencodeEvent(raw: OpencodeRawEvent): OpencodeServerEvent | null {
  if (!raw || typeof raw.type !== "string") return null;
  const sessionId = propSessionId(raw);
  let workState: OpencodeWorkState | undefined;

  switch (raw.type) {
    case "session.status": {
      const status = raw.properties?.status as { type?: string } | undefined;
      workState = status?.type === "idle" ? "idle" : "working";
      break;
    }
    case "session.idle":
    case "session.error":
      workState = "idle";
      break;
    case "permission.asked":
    case "permission.v2.asked":
      workState = "permission_blocked";
      break;
    case "permission.replied":
    case "permission.v2.replied":
      workState = "working";
      break;
    default:
      workState = undefined;
  }

  return { type: raw.type, sessionId, workState, raw };
}

// ── The sidecar ───────────────────────────────────────────────────────────────

const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;
const MAX_RESTART_DELAY_MS = 30_000;
const QUICK_EXIT_THRESHOLD_MS = 3_000;
const MAX_CONSECUTIVE_QUICK_EXITS = 5;
// Forks cluster within seconds (a user branching a session a few ways), so a short
// idle window keeps the sidecar warm across a burst while bounding the
// unauthenticated-serve exposure to ~a minute past the last fork instead of forever.
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/**
 * Manages one `opencode serve` subprocess and its HTTP + SSE channel. Lifecycle
 * rhymes with CodexAppServer: `start()`/`stop()`, `running`/`binaryMissing`
 * getters, exponential-backoff restart with a quick-exit circuit breaker, and an
 * ENOENT → `binaryNotFound` disable. Readiness is the server's own announce line
 * ("… listening on http://host:port") confirmed by a `/global/health` probe.
 *
 * Events: `ready` (healthy, port resolved), `event` (OpencodeServerEvent),
 * `workState` (sessionId, OpencodeWorkState) — the deduped state seam the daemon
 * feeds into sendAgentStatus — `error`, `exited`, `closed`, `binaryNotFound`,
 * `idleStopped` (self-torn-down after the idle timeout; the daemon drops its
 * singleton so the next fork lazily respawns a fresh one).
 */
export class OpencodeServer extends EventEmitter {
  private process: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private log: (msg: string) => void;
  private hostname: string;
  private requestedPort: number;
  private resolvedPort = 0;
  private cwd?: string;
  private opencodeBinary: string;
  private spawnFn: typeof spawn;
  private fetchImpl: typeof fetch;
  private healthTimeoutMs: number;
  private idleTimeoutMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private stopped = false;
  private healthy = false;
  private _binaryMissing = false;
  private restartDelay = 1000;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveQuickExits = 0;
  private lastSpawnTime = 0;
  private sseController: AbortController | null = null;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Basic auth for this launch: opencode serve requires it once
   *  OPENCODE_SERVER_PASSWORD is set, and codecast is its only client, so any
   *  other local process or page that finds the port is refused. */
  private password = "";
  /** The API this launch speaks, asked of the server once it is up. */
  private dialect: OpencodeDialect | null = null;
  private loadDialect: () => Promise<typeof import("./opencodeServerDialect.js")>;
  private readVersion: ReadOpencodeVersion | undefined;
  private openStore: (() => Promise<(OpencodeSql & { close?: () => void }) | null>) | null;
  /** What the serve child's env gains, asked once per instance: undefined until asked. */
  private serveEnvExtra: Record<string, string> | undefined;
  private serveEnvAsk: Promise<void> | null = null;
  /** A start is waiting for the version answer, and which one: stop() and a newer start() void an older one. */
  private spawnPending = false;
  private spawnGen = 0;

  constructor(opts: OpencodeServerOptions) {
    super();
    this.log = opts.log;
    this.hostname = opts.hostname || "127.0.0.1";
    this.requestedPort = opts.port ?? 0;
    this.cwd = opts.cwd;
    this.opencodeBinary = opts.opencodeBinary || "opencode";
    this.spawnFn = opts.spawnFn || spawn;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.loadDialect = opts.loadDialect ?? (() => import("./opencodeServerDialect.js"));
    this.readVersion = opts.readVersion;
    this.openStore = opts.openStore ?? (opts.spawnFn ? null : openMachineStore);
    if (!opts.readVersion && opts.spawnFn) this.serveEnvExtra = {};
  }

  start(): void {
    if (this.process || this.spawnPending) return;
    this.stopped = false;
    this.spawnProcess();
  }

  stop(): void {
    this.stopped = true;
    this.spawnGen++;
    this.spawnPending = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearIdleTimer();
    this.stopSse();
    this.killProcess();
  }

  get running(): boolean {
    return this.process !== null && this.process.exitCode === null && this.healthy;
  }

  get binaryMissing(): boolean {
    return this._binaryMissing;
  }

  get port(): number {
    return this.resolvedPort;
  }

  /** Headers every request to this launch carries. */
  private headers(extra?: Record<string, string>): Record<string, string> {
    return { authorization: `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${this.password}`).toString("base64")}`, ...extra };
  }

  get baseUrl(): string {
    return `http://${this.hostname}:${this.resolvedPort}`;
  }

  /** The env every child of this server starts from. */
  private baseEnv(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: agentSpawnPath(process.env.HOME && `${process.env.HOME}/.opencode/bin`) };
  }

  /** Asks `opencode --version` once per instance and keeps what a 2.x child needs on top of its env (see
   *  serveConfigContent). Never throws: when it cannot be answered the child starts as it always did. */
  private askServeEnv(): Promise<void> {
    this.serveEnvAsk ??= (async () => {
      let extra: Record<string, string> = {};
      try {
        const { serveConfigContent } = await this.loadDialect();
        const env = this.baseEnv();
        const { content, note } = await serveConfigContent(this.opencodeBinary, env, this.readVersion);
        if (note) this.log(`[opencode-server] ${note}`);
        if (content !== undefined && content !== env.OPENCODE_CONFIG_CONTENT) extra = { OPENCODE_CONFIG_CONTENT: content };
      } catch (err: any) {
        this.log(`[opencode-server] could not prepare the server's environment: ${err?.message ?? err}`);
      }
      this.serveEnvExtra = extra;
    })();
    return this.serveEnvAsk;
  }

  private spawnProcess(): void {
    if (this.serveEnvExtra !== undefined) return this.launch();
    // The child's env depends on the version, so the first spawn of an instance waits for the answer (bounded by the
    // version call's own timeout). stop() or a newer start() voids this one, and a child that appeared meanwhile wins.
    const gen = ++this.spawnGen;
    this.spawnPending = true;
    void this.askServeEnv().then(() => {
      if (gen !== this.spawnGen) return;
      this.spawnPending = false;
      if (!this.stopped && !this.process) this.launch();
    });
  }

  private launch(): void {
    const args = ["serve", "--hostname", this.hostname, "--port", String(this.requestedPort)];
    this.log(`[opencode-server] spawning: ${this.opencodeBinary} ${args.join(" ")}`);
    this.lastSpawnTime = Date.now();
    this.healthy = false;
    // Clear the previous life's port so THIS spawn's announce line re-triggers the
    // health confirm — without this the `!this.resolvedPort` guard below would swallow
    // a restarted process's announce, leaving the respawned sidecar never marked ready
    // (matters for the idle-stop → next-fork restart path).
    this.resolvedPort = 0;
    this.dialect = null;
    this.password = randomBytes(24).toString("base64url");

    let child: ChildProcess;
    try {
      child = this.spawnFn(this.opencodeBinary, args, {
        cwd: this.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...this.baseEnv(),
          ...this.serveEnvExtra,
          OPENCODE_SERVER_USERNAME: OPENCODE_USERNAME,
          OPENCODE_SERVER_PASSWORD: this.password,
          // OpenCode 2.x reads OPENCODE_PASSWORD first: one exported by a login shell would otherwise lock this client out.
          OPENCODE_PASSWORD: this.password,
        },
      });
    } catch (err: any) {
      this.handleSpawnFailure(err);
      return;
    }

    this.process = child;
    if (!child.stdout) {
      this.log("[opencode-server] failed to get stdout handle");
      this.scheduleRestart();
      return;
    }

    // The bound port arrives on the announce line; confirm health, then subscribe.
    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      const port = parseListeningPort(line);
      if (port && !this.resolvedPort) {
        this.resolvedPort = port;
        this.confirmHealthy();
      }
    });

    child.stderr?.on("data", (data: Buffer) => {
      const text = data.toString().trim();
      if (text && /error|fatal|unhandled/i.test(text)) this.log(`[opencode-server:stderr] ${text}`);
    });

    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.handleSpawnFailure(err);
        return;
      }
      this.log(`[opencode-server] process error: ${err.message}`);
      this.emit("error", err);
      this.cleanup();
      this.scheduleRestart();
    });

    child.on("close", (code, signal) => {
      this.log(`[opencode-server] process exited: code=${code} signal=${signal}`);
      const uptime = Date.now() - this.lastSpawnTime;
      if (uptime < QUICK_EXIT_THRESHOLD_MS) {
        this.consecutiveQuickExits++;
        if (this.consecutiveQuickExits >= MAX_CONSECUTIVE_QUICK_EXITS) {
          this.log(`[opencode-server] ${this.consecutiveQuickExits} consecutive quick exits, disabling`);
          this.stopped = true;
          this.cleanup();
          this.emit("closed");
          return;
        }
      } else {
        this.consecutiveQuickExits = 0;
      }
      this.emit("exited", code, signal);
      this.cleanup();
      if (!this.stopped) this.scheduleRestart();
      else this.emit("closed");
    });
  }

  private handleSpawnFailure(err: any): void {
    const msg = err?.message ?? String(err);
    const isNotFound = err?.code === "ENOENT" || msg.includes("ENOENT") || msg.includes("not found");
    this.log(`[opencode-server] spawn failed: ${msg}`);
    if (isNotFound) {
      this._binaryMissing = true;
      this.stopped = true;
      this.cleanup();
      this.emit("binaryNotFound", this.opencodeBinary);
    } else {
      this.emit("error", err instanceof Error ? err : new Error(msg));
      this.cleanup();
      this.scheduleRestart();
    }
  }

  /** Ask the server which API it speaks until it answers (bounded by healthTimeoutMs), then
   *  mark ready, reset backoff, and open the SSE stream. */
  private async confirmHealthy(): Promise<void> {
    // The child this check belongs to: a late answer or failure of an old start must not touch a newer child.
    const child = this.process;
    const mine = () => !this.stopped && this.process === child;
    try {
      // The module load is not the server's time to answer: the budget starts once it is in.
      const { probeOpencodeDialect } = await this.loadDialect();
      const deadline = Date.now() + this.healthTimeoutMs;
      let why = "";
      while (Date.now() < deadline && mine()) {
        const probe = await probeOpencodeDialect(this.fetchImpl, this.baseUrl, this.headers());
        if (!mine()) return;
        if (probe.kind === "ready") {
          this.dialect = probe.dialect;
          this.healthy = true;
          this.restartDelay = 1000;
          this.consecutiveQuickExits = 0;
          this.log(`[opencode-server] ready on ${this.baseUrl} (${probe.dialect.name} API)`);
          this.emit("ready", this.resolvedPort);
          this.subscribeEvents();
          // A sidecar that becomes ready but is never forked through must still
          // tear itself down — arm the idle countdown now, fork() re-arms it.
          this.armIdleTimer();
          return;
        }
        why = probe.why;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!this.healthy && mine()) {
        this.log("[opencode-server] health check timed out — killing unhealthy process");
        this.failStart(new Error(`opencode serve health check timed out${why ? ` (answered neither the 1.x nor the 2.x API: ${why})` : ""}`));
      }
    } catch (err: any) {
      // Anything thrown here (the dialect module failing to load, a probe that throws) would otherwise be an unhandled
      // rejection with the child left running and nothing to restart it.
      if (!mine()) return;
      this.log(`[opencode-server] could not confirm the server is ready: ${err?.message ?? err}`);
      this.failStart(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** The start of this child failed: say so and kill it. Its `close` handler then schedules the backoff restart (self-recovery),
   *  the same shape every other failure path here uses. A child left running after an 'error' once leaked forever (ct-39150). */
  private failStart(err: Error): void {
    try {
      this.emit("error", err);
    } finally {
      this.killProcess();
    }
  }

  /**
   * Open the dialect's event stream and stream typed events until the process stops. Reconnects on
   * a dropped stream while the server is still running. Because opencode's bus is
   * per-process, this only carries events for sessions driven through THIS server.
   */
  private async subscribeEvents(): Promise<void> {
    if (this.sseController || this.stopped || !this.process || !this.dialect) return;
    const controller = new AbortController();
    this.sseController = controller;
    try {
      const resp = await this.fetchImpl(`${this.baseUrl}${this.dialect.eventPath}`, {
        headers: this.headers({ accept: "text/event-stream" }),
        signal: controller.signal,
      });
      if (!resp.ok || !resp.body) {
        this.log(`[opencode-server] ${this.dialect.eventPath} returned ${resp.status}`);
        return;
      }
      for await (const frame of readSse(resp.body)) {
        const raw = opencodeEvent(frame);
        if (raw) this.dispatchEvent(raw);
      }
    } catch (err: any) {
      if (controller.signal.aborted) return; // deliberate stop
      this.log(`[opencode-server] event stream error: ${err?.message ?? err}`);
    } finally {
      if (this.sseController === controller) this.sseController = null;
    }
    // Reconnect if the server is still meant to be up.
    if (!this.stopped && this.running) {
      this.sseReconnectTimer = setTimeout(() => {
        this.sseReconnectTimer = null;
        this.subscribeEvents();
      }, 1000);
    }
  }

  private dispatchEvent(raw: OpencodeRawEvent): void {
    const mapped = (this.dialect?.mapEvent ?? mapOpencodeEvent)(raw);
    if (!mapped) return;
    this.emit("event", mapped);
    if (mapped.workState && mapped.sessionId) {
      this.emit("workState", mapped.sessionId, mapped.workState);
    }
  }

  private stopSse(): void {
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (this.sseController) {
      this.sseController.abort();
      this.sseController = null;
    }
  }

  private killProcess(): void {
    if (this.process) {
      this.process.kill("SIGTERM");
      const child = this.process;
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 5000);
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.healthy = false;
    this.stopSse();
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    this.process = null;
  }

  private scheduleRestart(): void {
    if (this.stopped) return;
    this.log(`[opencode-server] restarting in ${this.restartDelay}ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopped) this.spawnProcess();
    }, this.restartDelay);
    this.restartDelay = Math.min(this.restartDelay * 2, MAX_RESTART_DELAY_MS);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** (Re)start the idle countdown. When it fires the sidecar stops itself and emits
   *  `idleStopped` so the daemon can drop its singleton and lazily respawn on the
   *  next fork. `unref` so this timer never keeps the daemon alive on its own. */
  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.stopped) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.stopped || !this.process) return;
      this.log(`[opencode-server] idle ${this.idleTimeoutMs}ms — stopping sidecar`);
      this.emit("idleStopped");
      this.stop();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  // ── HTTP API ────────────────────────────────────────────────────────────────

  private readonly call: OpencodeCall = async <T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> => {
    if (!this.resolvedPort) throw new Error("opencode server not ready");
    const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers({ ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra }),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw Object.assign(new Error(`opencode ${method} ${path} → ${resp.status} ${text.slice(0, 200)}`), { status: resp.status });
    }
    return (await resp.json()) as T;
  };

  /** The API of this launch: asked of the server when it came up, so a call before that is refused rather than guessed. */
  private api(): OpencodeDialect {
    if (!this.dialect) throw new Error("opencode server not ready");
    return this.dialect;
  }

  /** Which API this launch speaks ("v1" or "v2"), or null before the server answered. */
  get apiVersion(): "v1" | "v2" | null {
    return this.dialect?.name ?? null;
  }

  /**
   * Fork a session by id (optionally before a message), returning the new session with
   * its REAL `ses_*` id. This is the verified cross-process capability: the parent
   * need not have been created by this server — the shared DB makes any session
   * forkable, and the minted id is one `opencode -s <id>` can actually resume
   * (unlike a synthetic copy id). `messageID` is the first message the fork must not
   * hold, on both APIs. OpenCode 2.x gives the copied messages new ids.
   */
  async fork(sessionId: string, opts: OpencodeForkOptions = {}): Promise<OpencodeApiSession> {
    const api = this.api();
    // Re-arm at the START too so the idle timer can't fire mid-fork (a fork is
    // bounded well under the idle window); the finally re-arms from completion.
    this.armIdleTimer();
    try {
      return await api.fork(this.call, sessionId, await this.planFork(api, sessionId, opts));
    } finally {
      // Fork is the only activity that keeps the sidecar alive — restart the idle
      // countdown from the end of each fork so a burst holds the server open but a
      // quiet period after it lets the server shut itself down.
      this.armIdleTimer();
    }
  }

  /** What to ask the server for: the cut it knows, or an error that sends the caller to rebuild the session from the
   *  conversation (opencodeForkPlan.ts says why a fork cannot keep it). */
  private async planFork(api: OpencodeDialect, sessionId: string, opts: OpencodeForkOptions): Promise<OpencodeForkOptions> {
    if (!this.openStore) return opts;
    const { planOpencodeFork, OpencodeForkRefusedError } = await import("./opencodeForkPlan.js");
    let db: Awaited<ReturnType<NonNullable<typeof this.openStore>>> = null;
    try {
      db = await this.openStore();
      const plan = planOpencodeFork(db, api.name, sessionId, opts.messageID);
      if (plan.kind === "rebuild") throw new OpencodeForkRefusedError(plan.why);
      return { ...opts, messageID: plan.messageID };
    } finally {
      try { db?.close?.(); } catch {}
    }
  }

  /** Sessions in this sidecar's project scope. */
  async listSessions(): Promise<OpencodeApiSession[]> {
    return this.api().listSessions(this.call);
  }

  /** Create a session driven through this server (its turns WILL stream on the event route).
   *  `directory` scopes it to that project (the session's cwd); the sidecar's own
   *  cwd otherwise. */
  async createSession(body: { title?: string; parentID?: string } = {}, opts: { directory?: string } = {}): Promise<OpencodeApiSession> {
    return this.api().createSession(this.call, body, opts.directory);
  }

  /**
   * Put `text` in a session's history WITHOUT starting a model turn. This is the import
   * channel: opencode exposes no history import, but a session's model context is its
   * messages, so a rebuilt conversation lands as one message the next turn reads. On 1.x
   * that is a `noReply` user message (verified live 2026-09-06: the TUI resumes and renders
   * it, and no assistant turn runs). On 2.x there is no `noReply`: it is a synthetic inbox
   * item that starts nothing and reaches the model with the person's next message.
   * Returns the stored item's id.
   */
  async appendUserMessage(sessionId: string, text: string, opts: { directory?: string } = {}): Promise<{ info: { id: string } }> {
    const api = this.api();
    this.armIdleTimer();
    try {
      return await api.seedHistory(this.call, sessionId, text, opts.directory);
    } finally {
      this.armIdleTimer();
    }
  }
}
