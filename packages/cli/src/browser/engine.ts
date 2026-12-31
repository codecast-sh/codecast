/**
 * agent-browser as the driving engine.
 *
 * `cast browser` began as its own CDP driver. Partway through it became clear
 * that Vercel Labs' agent-browser (Apache-2.0, Rust, one daemon per machine)
 * had independently reached every design decision we had — accessibility-tree
 * snapshots with stable element refs, a persistent daemon so a short command is
 * cheap, per-session tab pinning, batched steps, and a read-only copy of the
 * real Chrome profile so agents inherit the human's logins. It also carries a
 * long tail we would never fund: React introspection, Web Vitals, HAR capture,
 * accessibility audits, CPU profiles, video, and cloud browser providers.
 *
 * So the generic half moves to them and we keep the half only codecast can do:
 * screenshots that land inline in the conversation, the CLAUDE.md snippet that
 * teaches agents the command exists, and ownership tied to real codecast
 * sessions. This module is the seam between the two.
 *
 * Two properties are load-bearing:
 *
 * 1. **The agent never sees agent-browser.** Our verbs stay the vocabulary in
 *    CLAUDE.md, so the engine can be upgraded, pinned or swapped without
 *    rewriting the prose every agent on the machine has already read.
 *
 * 2. **Each codecast session gets its own isolated browser session**, by
 *    passing `ownerKey()` through as `AGENT_BROWSER_SESSION`. That replaces the
 *    tab-ownership bookkeeping we used to keep, and is stronger than it was: a
 *    convention could be walked through with an explicit tab id, whereas
 *    separate sessions genuinely cannot see each other's tabs.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, whichBin } from "../proc.js";
import { narrated } from "./narrate.js";
import { expireIfSpent, remainingMs, setStage } from "./deadline.js";
import { browserHome } from "./profile.js";
import { absoluteFileArgs } from "./engineFileArgs.js";
import { withFileLockSync } from "../lockFile.js";
import { frontAppPid, restoreFocusIfStolen } from "./focusGuard.js";
import { readState } from "./instance.js";
import { agentTabStampSource } from "./observe.js";
import { ownerKey } from "./owner.js";
import { MUTATION_CLOCK_SOURCE } from "./snapshotSettle.js";
import { policyRefusal } from "../config/managedPolicy.js";

/** Pinned: agent-browser is pre-1.0, so an unpinned upgrade can move the CLI
 *  surface under us. Bump deliberately, with the parity tests re-run. */
export const ENGINE_VERSION = "0.34.0";
export const ENGINE_PACKAGE = "agent-browser";

/** Where we install our own copy when the machine has none. */
export function engineHome(): string {
  return path.join(browserHome(), "engine");
}

/**
 * Find the engine binary.
 *
 * Checked in order of "closest to what the user chose": an explicit override,
 * then anything already on PATH (a global npm or Homebrew install they manage
 * themselves), then this repo's node_modules, then our managed copy. The
 * compiled `cast` binary has no node_modules of its own, which is why a managed
 * install has to exist at all.
 */
export function findEngine(): string | null {
  const candidates: string[] = [];
  if (process.env.CAST_BROWSER_ENGINE) candidates.push(process.env.CAST_BROWSER_ENGINE);

  const onPath = whichBin(ENGINE_PACKAGE);
  if (onPath) candidates.push(onPath);

  // Relative to this module, for a source or npm install.
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "../../node_modules/.bin", ENGINE_PACKAGE));
    candidates.push(path.resolve(here, "../../../../node_modules/.bin", ENGINE_PACKAGE));
  } catch {
    /* import.meta.url is unavailable in some bundles */
  }

  candidates.push(path.join(engineHome(), "node_modules", ".bin", ENGINE_PACKAGE));

  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      /* unreadable path */
    }
  }
  return null;
}

export interface InstallResult {
  binary: string;
  installed: boolean;
}

/**
 * Make sure an engine exists, installing a private copy if not.
 *
 * Installed under `~/.codecast/browser/engine` rather than globally: `npm i -g`
 * needs write access to a directory the user may not own, and silently changing
 * a machine-wide binary is not ours to do. A local prefix is self-contained and
 * removable with one `rm -rf`.
 *
 * Several agents' first `cast browser` calls can land at once, and two npm runs
 * into one prefix race; the lock makes the later ones wait, then find the copy.
 */
export function ensureEngine(opts: { quiet?: boolean } = {}): InstallResult {
  const existing = findEngine();
  if (existing) return { binary: existing, installed: false };

  const home = engineHome();
  fs.mkdirSync(home, { recursive: true });
  return withFileLockSync(path.join(home, "install.lock"), () => installEngine(home, opts), { waitMs: 5 * 60_000, staleMs: 10 * 60_000 });
}

function installEngine(home: string, opts: { quiet?: boolean }): InstallResult {
  const existing = findEngine();
  if (existing) return { binary: existing, installed: false };
  if (!opts.quiet) {
    process.stderr.write(`  installing the browser engine (${ENGINE_PACKAGE}@${ENGINE_VERSION}), one time…\n`);
  }
  const res = spawnSync(
    "npm",
    ["install", `${ENGINE_PACKAGE}@${ENGINE_VERSION}`, "--prefix", home, "--no-save", "--silent"],
    { encoding: "utf-8", stdio: ["ignore", "ignore", "pipe"] },
  );
  if (res.status !== 0) {
    // npm's own last word (or why it could not start) is the reason worth keeping.
    const npmSaid = res.error?.message ?? String(res.stderr ?? "").trim().split("\n").filter(Boolean).pop();
    throw new Error(
      `could not install the browser engine${npmSaid ? ` (npm: ${npmSaid})` : ""}.\n` +
        `  Install it yourself with:  npm install -g ${ENGINE_PACKAGE}\n` +
        `  or point cast at an existing copy:  CAST_BROWSER_ENGINE=/path/to/${ENGINE_PACKAGE}`,
    );
  }
  const found = findEngine();
  if (!found) throw new Error(`the browser engine installed but could not be found under ${home}`);
  return { binary: found, installed: true };
}

export interface EngineRun {
  status: number;
  stdout: string;
  stderr: string;
}

export interface EngineOptions {
  /** Override the session key; defaults to this codecast session. */
  session?: string | null;
  /**
   * The browser this session drives, as the engine's cdp option takes it: a
   * browser socket URL for the extension bridge (its `/json/version` route
   * refuses a caller with no token, and the token rides in the URL path).
   * Absent for the managed clone, whose port runEngine reads from the state
   * file.
   */
  cdp?: string;
  timeoutMs?: number;
  /** Stream output straight through instead of capturing it. */
  inherit?: boolean;
  /**
   * What this run is doing, in words for the person at the terminal. Set,
   * the run is asynchronous and narrated (narrate.ts): a run past a second
   * and a half says what it is waiting on and how long it has been, so a
   * page that takes half a minute to attach and load on a loaded machine
   * does not read as a hang. Unset, the run is synchronous and silent.
   */
  narrate?: string;
}

/**
 * The session key this codecast session drives under.
 *
 * `ownerKey()` is stable across the many short-lived processes one agent runs
 * and distinct between agents, which is exactly what an isolated browser
 * session needs. Falling back to a shared default is deliberate: a human at a
 * terminal has one obvious intent and should not be handed a private browser
 * they then cannot see.
 */
export function engineSession(detectSessionId?: () => string | null, env: NodeJS.ProcessEnv = process.env): string {
  const key = ownerKey(detectSessionId, env);
  return withTabName(key ? engineSessionKey(key) : "default", env[BROWSER_TAB_ENV], destination);
}

/** An owner key as the engine session name: names end up in paths and process
 *  listings, so keep them plain. */
export function engineSessionKey(owner: string): string {
  return owner.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, SESSION_KEY_MAX);
}

/** The socket path (~/.agent-browser/<key>.sock) must stay under the OS limit. */
const SESSION_KEY_MAX = 60;

/**
 * A named tab of one agent: `--tab <name>` on any browser verb, or this
 * variable. Task and workflow subagents inherit their parent's harness id, so
 * without a name they all drive the parent's single tab and navigate each
 * other's pages. Each name is an engine session and a pinned tab of its own,
 * still owned by the same agent: the reaper keeps it while the agent lives.
 */
export const BROWSER_TAB_ENV = "CAST_BROWSER_TAB";

// Two bridges can assign the same numeric Chrome tab id. Keep their engine
// sockets, pinned tabs and element references separate across invocations.
let destination: string | undefined;
export function setBrowserDestination(value?: string): void {
  destination = value;
}

/** Between the owner part of a key and its tab name. Flattened owner keys
 *  never hold `__` (uuids and pane ids flatten to single `-`/`_` runs only
 *  from `:`/`%`, and names are sanitized to drop `_`). */
const TAB_SEPARATOR = "__";

/** One letter, so a name beside it stays readable; a laptop's port never is one. */
const HOST_ROUTE = "h";

/** A session key with a tab name on it, kept within SESSION_KEY_MAX once a
 *  mode suffix is added; a long name is shortened with a hash so two long
 *  names never collapse into one tab. */
export function withTabName(base: string, name: string | undefined, target?: string): string {
  const clean = (name ?? "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  // The browser this tab is in, ahead of its name (routedTab reads it back).
  // A sanitized name holds no underscore, so no name can pass for a route.
  const route = target === "host" ? `${HOST_ROUTE}_` : target ? `${Number(target.slice("link-".length)).toString(36)}_` : "";
  if (!route && !clean) return base;
  const room = SESSION_KEY_MAX - MODE_SUFFIX_MAX - TAB_SEPARATOR.length;
  const owner = base.slice(0, room - 8);
  const left = room - owner.length - route.length;
  let tab = clean;
  if (clean.length > left) {
    const digest = createHash("sha1").update(clean).digest("hex");
    // A route beside a very long owner leaves 3 characters, too few for hex to tell names apart.
    const hash = (route ? BigInt(`0x${digest}`).toString(36) : digest).slice(0, Math.min(4, left));
    const stem = clean.slice(0, Math.max(0, left - 5));
    tab = stem ? `${stem}-${hash}` : hash;
  }
  return `${owner}${TAB_SEPARATOR}${route}${tab}`;
}

/**
 * Use a named tab for the rest of this process (`--tab <name>`, or its alias
 * `--session <name>`, the engine's own word). An existing tab's id is refused:
 * `--tab <id>` acted on that tab in the old driver, and here it would mint an
 * empty tab named after it.
 */
export function requestTabName(name: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (!name) return;
  if (/^([0-9a-f]{8}|[0-9a-f]{32}|t\d+)$/i.test(name)) {
    throw new Error(`--tab names a tab of your own (e.g. --tab checkout); '${name}' is an existing tab's id. To act on that tab: cast browser tab switch ${name}`);
  }
  env[BROWSER_TAB_ENV] = name;
}

/** The tab name in a session key, or null for the agent's default tab. */
export function tabNameOf(session: string): string | null {
  const i = baseSessionKey(session).lastIndexOf(TAB_SEPARATOR);
  return i >= 0 ? baseSessionKey(session).slice(i + TAB_SEPARATOR.length) : null;
}

/** The browser a session key names (this host, or a laptop link's port in base
 *  36) and the tab's own name, even outside the command that selected it. */
export function routedTab(session: string) {
  const match = /^([a-z0-9]+)_(.*)$/.exec(tabNameOf(session) ?? "");
  return match ? { destination: match[1] === HOST_ROUTE ? "host" : match[1], name: match[2] } : null;
}

/** The agent behind a session key: no mode suffix and no tab name. What
 *  liveness reads, so every named tab lives exactly as long as its agent. */
export function ownerOfSessionKey(session: string): string {
  const base = baseSessionKey(session);
  const i = base.lastIndexOf(TAB_SEPARATOR);
  return i >= 0 ? base.slice(0, i) : base;
}

/**
 * Real mode is a second engine session on the bridge port. The daemon resets
 * its tab whenever a session's launch flags change, so a session driving the
 * real Chrome and the same session driving the clone must never share a key:
 * the real one carries this suffix, and every other part of the CLI (the
 * reaper, the pinned tab, the footer) reads the mode back off the key with
 * the three functions below, never by looking at the suffix itself.
 */
const REAL_SESSION_SUFFIX = "-real";

/**
 * The desktop pane is a third browser under the same rule: the codecast
 * desktop app's own Chromium, reached over the CDP port it already opens
 * (desktopPane.ts). Its engine session carries this suffix so the daemon that
 * drives a pane never shares a key, a tab or a launch config with the one
 * driving the human's Chrome or the clone.
 */
const PANE_SESSION_SUFFIX = "-pane";

const MODE_SUFFIX_MAX = Math.max(REAL_SESSION_SUFFIX.length, PANE_SESSION_SUFFIX.length);

export function realSessionKey(session: string): string {
  if (isRealSession(session)) return session;
  const base = baseSessionKey(session);
  return `${base.slice(0, SESSION_KEY_MAX - REAL_SESSION_SUFFIX.length)}${REAL_SESSION_SUFFIX}`;
}

export function isRealSession(session: string): boolean {
  return session.endsWith(REAL_SESSION_SUFFIX);
}

export function paneSessionKey(session: string): string {
  if (isPaneSession(session)) return session;
  const base = baseSessionKey(session);
  return `${base.slice(0, SESSION_KEY_MAX - PANE_SESSION_SUFFIX.length)}${PANE_SESSION_SUFFIX}`;
}

export function isPaneSession(session: string): boolean {
  return session.endsWith(PANE_SESSION_SUFFIX);
}

/** The inverse of realSessionKey and paneSessionKey: the key with no mode on it. */
export function baseSessionKey(session: string): string {
  if (isRealSession(session)) return session.slice(0, -REAL_SESSION_SUFFIX.length);
  if (isPaneSession(session)) return session.slice(0, -PANE_SESSION_SUFFIX.length);
  return session;
}

// ---------------------------------------------------------------------------
// The browser each session drives
// ---------------------------------------------------------------------------
//
// The engine does not launch a browser of its own. It attaches over CDP to a
// browser that already exists and pins each session to a tab of its own
// (`--pin-tab`). By default that is the one managed Chrome on this machine
// (managedBrowser.ts) — the same browser the built-in driver uses; for a
// `-real` session key (realSessionKey) it is the human's own Chrome, reached
// through the extension bridge host (bridge/real.ts engineBrowserFor). Either
// way everything the engine is good at (isolation between sessions, its
// verbs) is kept while the browser itself stays one visible window that
// opened without taking focus, holds the human's logins, and can be pointed
// at by the web's "open tab" link. A browser per session was tried first:
// each launch is a new Chrome window that takes focus on macOS, and copies
// of the profile piled up in the tmp dir.

/**
 * Where the engine keeps its per-session daemon files (pid, socket, target).
 *
 * This must resolve exactly as the engine's own `get_socket_dir` does
 * (connection.rs): `AGENT_BROWSER_SOCKET_DIR` when set and non-empty, else
 * `$XDG_RUNTIME_DIR/agent-browser` when that is set and non-empty, else
 * `~/.agent-browser`. cast writes a session's tab binding into this directory
 * before the daemon's first attach (pinnedTab.ts) and reads it back to reap
 * (engineReap.ts); a directory the daemon does not read means it never adopts
 * the pinned tab and opens a second one instead.
 */
export function engineStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_BROWSER_SOCKET_DIR) return env.AGENT_BROWSER_SOCKET_DIR;
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, "agent-browser");
  return path.join(os.homedir(), ".agent-browser");
}

/**
 * The page init script the engine runs before any script of every document
 * it drives: the agent-tab stamp (observe.ts agentTabStampSource), which is
 * how a codecast page knows not to hand an agent's tab to the desktop app,
 * and the mutation clock a snapshot reads to know whether the page moved
 * while it was captured (snapshotSettle.ts).
 * The built-in driver and the extension stamp their tabs themselves; engine
 * sessions have no CDP session of cast's own, so the engine carries it.
 *
 * Written once under the engine home and rewritten only when the source
 * changes, so the path on the command line is identical on every call
 * (runEngine's flags must never vary between commands).
 */
export function agentTabInitSource(): string {
  return `${agentTabStampSource()};\n${MUTATION_CLOCK_SOURCE};\n`;
}

export function agentTabInitScript(home = engineHome()): string {
  const file = path.join(home, "agent-tab.js");
  const source = agentTabInitSource();
  try {
    if (fs.readFileSync(file, "utf-8") === source) return file;
  } catch {}
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

/** The debugging port of the managed browser, or null when none is recorded. */
export function managedPort(): number | null {
  const state = readState();
  return state?.port ?? null;
}

/**
 * Run the engine attached to the session's browser: the managed clone by
 * default, the bridge for a `-real` key (opts.cdp).
 *
 * The flags are the same on every call on purpose: the daemon treats a changed
 * launch configuration (a different port, environment or profile) as a reason
 * to reset its tab, so nothing here may vary between one command and the next
 * except the command itself.
 *
 * The browser goes in the environment (AGENT_BROWSER_CDP, which the engine
 * reads exactly as `--cdp`), never on the command line: in real mode it is a
 * URL carrying the bridge token, and on macOS every user can read every
 * other user's process arguments.
 *
 * The engine leaves a daemon running that serves every later command from the
 * directory it was first started in. It starts in the home directory, so it
 * holds no worktree (`cast ws destroy` refuses one a process sits in), and
 * every file argument is made absolute first: the engine hands a relative path
 * to that daemon as it is.
 */
export function runEngine(args: string[], opts: EngineOptions & { narrate: string }): Promise<EngineRun>;
export function runEngine(args: string[], opts?: EngineOptions): EngineRun;
export function runEngine(args: string[], opts: EngineOptions = {}): EngineRun | Promise<EngineRun> {
  const binary = findEngine();
  if (!binary) {
    throw new Error(
      `the browser engine is not installed — run \`cast browser start\` once, or install it with ` +
        `\`npm install -g ${ENGINE_PACKAGE}\``,
    );
  }
  const cdp = opts.cdp ?? managedPort();
  if (!cdp) {
    return { status: 1, stdout: "", stderr: "no managed browser is running — run `cast browser start`" };
  }

  const session = opts.session ?? engineSession();
  const full = [...absoluteFileArgs(args), "--pin-tab", "--init-script", agentTabInitScript()];
  // Never past the verb's whole budget (deadline.ts): a synchronous run
  // blocks the timer that would otherwise end it.
  const left = remainingMs();
  setStage(opts.narrate ?? `waiting for the browser engine (\`${args[0] ?? ""}\`)`);
  const launch = {
    cwd: os.homedir(),
    timeout: Math.max(1, Math.min(opts.timeoutMs ?? 120_000, left ?? Infinity)),
    stdio: (opts.inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"]) as ["ignore", "inherit" | "pipe", "inherit" | "pipe"],
    env: {
      ...process.env,
      // The isolation that replaces our tab-ownership bookkeeping.
      AGENT_BROWSER_SESSION: session,
      AGENT_BROWSER_CDP: String(cdp),
    },
  };

  // The engine raises Chrome as a side effect of ordinary commands; if it
  // takes the front during this call, hand focus back (focusGuard.ts).
  const front = frontAppPid();
  if (opts.narrate) {
    const run = new Promise<EngineRun>((resolve, reject) => {
      const child = spawn(binary, full, launch);
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr?.setEncoding("utf-8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
    });
    return narrated(opts.narrate, run).finally(() => {
      restoreFocusIfStolen(front);
      expireIfSpent();
    });
  }
  const res = spawnSync(binary, full, { encoding: "utf-8", ...launch });
  restoreFocusIfStolen(front);
  expireIfSpent();

  return {
    status: res.status ?? 1,
    stdout: (res.stdout as string) ?? "",
    stderr: (res.stderr as string) ?? "",
  };
}

/**
 * Run the engine asking for JSON, and parse it.
 *
 * The engine wraps every response as `{success, data}`. Returning `data`
 * directly keeps that envelope out of the rest of the codebase, so if it ever
 * changes shape only this function moves.
 */
export function runEngineJson<T = any>(args: string[], opts: EngineOptions = {}): T {
  return parseEngineJson<T>(runEngine([...args, "--json"], opts));
}

/**
 * The `data` out of one `--json` run the caller already made.
 *
 * Split from runEngineJson so a command that needs the run's other output too
 * — `shot --annotate --json`, whose legend and file both come from one
 * screenshot — parses the envelope the same way instead of running twice.
 */
export function parseEngineJson<T = any>(res: EngineRun): T {
  const text = res.stdout.trim();
  if (!text) {
    throw new Error(res.stderr.trim() || `the browser engine returned nothing (exit ${res.status})`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON: usually a human-readable error the engine printed before it
    // got as far as formatting a response. Pass it through rather than
    // reporting a parse failure the reader can do nothing with.
    throw new Error(text.split("\n")[0] || `the browser engine returned unparseable output`);
  }
  if (parsed && parsed.success === false) {
    throw new Error(parsed.error?.message || parsed.error || "the browser engine reported a failure");
  }
  return (parsed?.data ?? parsed) as T;
}

/**
 * The oldest engine we will drive.
 *
 * Separate from ENGINE_VERSION on purpose: that is what a fresh install gets,
 * this is the floor an already-installed copy must clear. A machine that
 * installed the engine weeks ago should keep working rather than be forced to
 * upgrade on our schedule, but a copy old enough to be missing verbs we rely on
 * must not be driven silently — the failure would surface as "unknown command"
 * from a tool the agent did not know it was using.
 */
export const ENGINE_MIN_VERSION = "0.30.0";

/** Compare dotted versions. Returns <0, 0, >0 like a sort comparator. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export type EngineFitness =
  | { ok: true; version: string }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "too-old"; version: string };

/**
 * Is the installed engine one we are willing to drive?
 *
 * Deterministic, so the built-in fallback is chosen for a stated reason rather
 * than by whichever call happened to fail first.
 */
export function engineFitness(): EngineFitness {
  if (!findEngine()) return { ok: false, reason: "missing" };
  const v = engineVersion();
  // A copy that will not report its version is not evidence of a bad copy;
  // driving it and letting a real error speak is better than refusing on a
  // guess.
  if (!v) return { ok: true, version: "unknown" };
  if (compareVersions(v, ENGINE_MIN_VERSION) < 0) return { ok: false, reason: "too-old", version: v };
  return { ok: true, version: v };
}

/** How long a failed first-use install is left alone before cast tries again,
 *  so a machine with no npm or no network does not pay for one on every call. */
const INSTALL_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Should the engine drive? Installs it on first use, on a laptop and a cloud
 * host alike: without it an agent gets the built-in driver, which lacks verbs
 * the agent docs tell it to run (read, handoff, subscribe). When the install
 * cannot run, says so in one line and leaves the built-in driver to it.
 */
export function resolveEngine(io: {
  env?: NodeJS.ProcessEnv;
  fitness?: () => EngineFitness;
  install?: () => unknown;
  warn?: (line: string) => void;
  now?: number;
  browserDisabled?: () => boolean;
} = {}): boolean {
  const {
    env = process.env,
    fitness = engineFitness,
    install = ensureEngine,
    warn = (l) => process.stderr.write(`  ! ${l}\n`),
    now = Date.now(),
    browserDisabled = () => policyRefusal("browser_control_disabled") !== null,
  } = io;
  if (env.CAST_BROWSER_LEGACY === "1") return false;
  const fit = fitness();
  if (fit.ok) return true;
  if (fit.reason === "too-old") {
    warn(`browser engine ${fit.version} is older than ${ENGINE_MIN_VERSION}; using the built-in driver. Upgrade with: npm install -g ${ENGINE_PACKAGE}@${ENGINE_VERSION}`);
    return false;
  }
  // A test that registers `cast browser` must not reach the network for npm.
  if (env.NODE_ENV === "test") return false;
  // Registration runs before the policy refusal (and `cast agent-context`
  // registers every group), so a machine whose policy turns browser control
  // off must not install a browser engine on the way to refusing it.
  if (browserDisabled()) return false;
  const failedMarker = path.join(engineHome(), "install-failed");
  let failedAt = 0;
  let why = "";
  try {
    failedAt = fs.statSync(failedMarker).mtimeMs;
    why = fs.readFileSync(failedMarker, "utf-8").trim();
  } catch {
    /* never failed */
  }
  if (now - failedAt >= INSTALL_RETRY_MS) {
    try {
      install();
      fs.rmSync(failedMarker, { force: true });
      return true;
    } catch (err) {
      why = (err as Error).message.split("\n")[0];
      try {
        fs.mkdirSync(path.dirname(failedMarker), { recursive: true });
        fs.writeFileSync(failedMarker, why);
      } catch {
        /* the marker only spares retries */
      }
    }
  }
  warn(`no browser engine${why ? ` (${why})` : ""}, so read, handoff, subscribe and the other engine verbs are unavailable; using the built-in driver. Install with: npm install -g ${ENGINE_PACKAGE}@${ENGINE_VERSION}`);
  return false;
}

/**
 * The engine's own `--help` for one verb, or null when it cannot answer.
 *
 * Runs the binary directly, with no browser and no `--pin-tab`: help must
 * work with no browser running. This is what `cast browser help <verb>` renders from, so
 * the flag documentation is the engine's own and cannot drift from what the
 * passthrough actually accepts.
 */
export function engineHelpText(engineVerb: string): string | null {
  const binary = findEngine();
  if (!binary) return null;
  const res = spawnSync(binary, [engineVerb, "--help"], { encoding: "utf-8", timeout: 15_000 });
  if (res.status !== 0) return null;
  const text = (((res.stdout as string) ?? "") + ((res.stderr as string) ?? "")).trim();
  // A verb the engine does not know prints its generic usage error.
  if (!text || /^Unknown command:/m.test(text)) return null;
  return text;
}

/**
 * Version string of the installed engine. Every `cast browser …` asks at
 * registration (engineFitness), so the answer is remembered on disk against
 * the binary it came from (its resolved path, size and mtime): the engine is
 * spawned for `--version` only when that file is new or has changed.
 */
export function engineVersion(): string | null {
  const binary = findEngine();
  if (!binary) return null;
  const stamp = engineBinaryStamp(binary);
  const cacheFile = path.join(engineHome(), "version-cache.json");
  if (stamp) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf-8")) as { stamp?: unknown; version?: unknown };
      if (cached.stamp === stamp && typeof cached.version === "string" && cached.version) return cached.version;
    } catch {
      /* no cache yet, or an unreadable one: ask the engine */
    }
  }
  const res = spawnSync(binary, ["--version"], { encoding: "utf-8", timeout: 15_000 });
  if (res.status !== 0) return null;
  const version = ((res.stdout as string) ?? "").trim().replace(/^agent-browser\s+/, "") || null;
  if (stamp && version) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ stamp, version }));
    } catch {
      /* the cache is a saving, never a requirement */
    }
  }
  return version;
}

/** What identifies one installed engine binary, or null when it cannot be read. */
function engineBinaryStamp(binary: string): string | null {
  try {
    const real = fs.realpathSync(binary);
    const st = fs.statSync(real);
    return `${real}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The engine's tabs
// ---------------------------------------------------------------------------

interface EngineTab {
  tabId: string;
  targetId: string;
  active?: boolean;
  title?: string;
  url?: string;
}

/** Tabs this session owns, as the engine reports them. */
export function engineTabs(opts: EngineOptions = {}): EngineTab[] {
  try {
    const data = runEngineJson<{ tabs?: EngineTab[] }>(["tab", "list"], opts);
    return data?.tabs ?? [];
  } catch {
    return [];
  }
}
