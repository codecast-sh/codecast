// The session a process was started by, read from the environment it was
// exec'd with. An agent's shell exports its session id, and every process
// that shell starts inherits it, including ones that leave the agent's
// process tree: a job backgrounded with `&` or nohup is reparented to init,
// yet still names the session. A process's exec environment never changes,
// so each one is read once per process generation.
import fs from "node:fs";
import path from "node:path";
import { darwinExecStrings, darwinProcess, darwinProgram } from "./darwinProcess.js";
import { AGENT_START_JITTER_MS, type ProcessInfo } from "./resourceMonitor.js";
import { sessionIdFromEnv } from "./sessionIdentity.js";
import { execFileAsync } from "./proc.js";
import { noTerminal } from "./psTerminal.js";
import { tmuxSocketDir } from "./tmuxRoute.js";

/** The variables that name the session a process works for (sessionIdFromEnv reads them). */
export const SESSION_ENV_KEYS = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "CODECAST_SESSION_ID", "CODECAST_MANAGED_SESSION"];
/** Env credentials Claude bills ahead of its credential store, so an inherited
 *  one (a dotfile, a unit's EnvironmentFile, tmux) survives every switch. */
export const STORE_OUTRANKING_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
const KEYS = [...SESSION_ENV_KEYS, "TMUX", "TERM_PROGRAM", "ORCA_PANE_KEY", "CLAUDE_SECURESTORAGE_CONFIG_DIR", ...STORE_OUTRANKING_ENV];

/** An environment that names no session: for what the daemon starts on its own behalf. */
export function withoutSessionIds<T extends Record<string, string | undefined>>(env: T): T {
  const out = { ...env };
  for (const k of SESSION_ENV_KEYS) delete out[k];
  return out;
}

/** Sessions from `tmux show-environment -t <s>` output that name `sessionId`. */
export function tmuxEnvNamesSession(showEnvironment: string, sessionId: string): boolean {
  return sessionIdFromEnv(pickEnv(showEnvironment.split("\n"))) === sessionId;
}

/**
 * The tmux options that make a session an agent creates carry the agent's id:
 * tmux copies only the variables in `update-environment` from the creating
 * client, so without them every pane inherits the server's environment and
 * names nobody. Returns the `set-option` calls still needed, given the current value.
 */
export function tmuxSessionEnvUpdates(current: string): string[][] {
  const have = new Set(current.split(/\s+/).filter(Boolean));
  return SESSION_ENV_KEYS.filter((k) => !have.has(k)).map((k) => ["set-option", "-ga", "update-environment", k]);
}
type Env = Record<string, string>;

/** Pick the keys we care about out of NUL-separated `KEY=value` strings. */
export function pickEnv(strings: Iterable<string>): Env {
  const out: Env = {};
  for (const s of strings) {
    const eq = s.indexOf("=");
    if (eq > 0 && KEYS.includes(s.slice(0, eq))) out[s.slice(0, eq)] = s.slice(eq + 1);
  }
  return out;
}

function readEnvStrings(pid: number): string[] | null {
  try {
    if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0");
    if (process.platform === "darwin") return darwinExecStrings(pid)?.env ?? null;
  } catch {}
  return null;
}

function readEnv(pid: number): Env | null {
  const strings = readEnvStrings(pid);
  return strings && pickEnv(strings);
}

/** The session a process was started by, as its environment names it. */
export function envSessionOf(pid: number, read: (pid: number) => Env | null = readEnv): string | null {
  const env = read(pid);
  return env && sessionIdFromEnv(env);
}

/**
 * Whether the environment a tmux server was started with puts it on the default
 * socket tmux answers from under `env`. tmux takes the socket TMUX names, else
 * `default` under TMUX_TMPDIR, else under /tmp. False whenever that cannot be
 * shown: a kill rests on it. An environment without PATH was hidden by the
 * kernel or overwritten, and a socket directory that is gone names nothing.
 */
export function onDefaultTmuxSocket(pid: number, env: NodeJS.ProcessEnv = process.env, read: (pid: number) => string[] | null = readEnvStrings): boolean {
  const strings = read(pid);
  const value = (key: string) => strings?.find((s) => s.startsWith(`${key}=`))?.slice(key.length + 1);
  if (!value("PATH")) return false;
  const socket = value("TMUX")?.split(",")[0] || path.join(tmuxSocketDir({ TMUX_TMPDIR: value("TMUX_TMPDIR") }), "default");
  if (!path.isAbsolute(socket)) return false;
  try {
    const real = (p: string) => path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    return real(socket) === real(path.join(tmuxSocketDir(env), "default"));
  } catch {
    return false;
  }
}

/**
 * The terminal app a process runs in, from the TERM_PROGRAM it was exec'd
 * with ("ghostty", "iTerm.app", "tmux", …). Delivery picks its injector from
 * this, and only Claude Code's SessionStart hook records it, so an agent with
 * no hook (Codex, cursor-agent, …) is read here instead.
 */
export function terminalProgramOf(pid: number, read: (pid: number) => Env | null = readEnv): string | undefined {
  return read(pid)?.TERM_PROGRAM || undefined;
}

/** The Orca pane ("<tabId>:<leafId>") a process was started in; orca.ts finds its live terminal from it. */
export function orcaPaneKeyOf(pid: number, read: (pid: number) => Env | null = readEnv): string | undefined {
  return read(pid)?.ORCA_PANE_KEY || undefined;
}

/** The tmux session a process was started in, as `<server pid>,<session number>`: a program that detached itself still carries it. */
export function tmuxSessionKeyOf(pid: number, read: (pid: number) => Env | null = readEnv): string | undefined {
  return read(pid)?.TMUX?.split(",").slice(-2).join(",") || undefined;
}

/**
 * Whether a Claude Code process reads its login from the credential store at
 * `storeDir`. Only a process launched with that store follows a switch that
 * rewrites it; one started by hand reads the keychain and keeps the account it
 * had, and one carrying a STORE_OUTRANKING_ENV credential runs on it whatever
 * the store holds. Undefined when the environment cannot be read.
 */
export function followsCredentialStore(pid: number, storeDir: string, read: (pid: number) => Env | null = readEnv): boolean | undefined {
  const env = read(pid);
  if (!env) return undefined;
  if (STORE_OUTRANKING_ENV.some((k) => env[k])) return false;
  return env.CLAUDE_SECURESTORAGE_CONFIG_DIR?.normalize("NFC") === storeDir.normalize("NFC");
}

type TtyRow = { ppid: number; tty: string; comm: string };
async function psTtyRow(pid: number): Promise<TtyRow | null> {
  const p = darwinProcess(pid);
  // `comm` as ps prints it: the program the process was exec'd as, with its path.
  if (p !== undefined) return p && { ppid: p.ppid, tty: p.tty, comm: darwinProgram(p) };
  try {
    const m = (await execFileAsync("ps", ["-o", "ppid=,tty=,comm=", "-p", String(pid)], { timeout: 5_000 })).stdout.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    return m ? { ppid: Number(m[1]), tty: m[2], comm: m[3] } : null;
  } catch {
    return null;
  }
}

/** The TERM_PROGRAM a terminal app sets, from the path of its own process. */
export function terminalProgramForApp(comm: string): string | undefined {
  const name = comm.split("/").pop() ?? "";
  if (/^ghostty$/i.test(name)) return "ghostty";
  if (/^iTerm(2|Server)/.test(name)) return "iTerm.app";
  if (name === "Terminal" && comm.includes("Terminal.app")) return "Apple_Terminal";
  if (/^kitty$/.test(name)) return "kitty";
  if (/^wezterm(-gui)?$/.test(name)) return "WezTerm";
  if (/^alacritty$/i.test(name)) return "Alacritty";
  if (/^tmux/.test(name)) return "tmux";
  if (/^herdr$/.test(name)) return "herdr";
  if (/^Orca( Helper)?$/.test(name)) return "Orca";
  return undefined;
}

/**
 * terminalProgramOf, falling back to the terminal app that owns the process's
 * tty. A Node agent that renames its process (pi) overwrites the memory its
 * environment is read from, and macOS hides the environment of /bin/bash and
 * /bin/zsh, so the shell above it often tells nothing either. Walking up the
 * processes on the same tty always ends at the one that opened it: the
 * terminal app (or the tmux server), named by its executable.
 */
export async function terminalProgramOnTty(pid: number, read: (pid: number) => Env | null = readEnv, row: (pid: number) => Promise<TtyRow | null> = psTtyRow): Promise<string | undefined> {
  const self = terminalProgramOf(pid, read);
  if (self) return self;
  let tty: string | undefined;
  for (let p = pid, hops = 0; p > 1 && hops < 8; hops++) {
    const r = await row(p);
    if (!r) return undefined;
    if (tty === undefined) {
      if (noTerminal(r.tty)) return undefined;
      tty = r.tty;
    } else if (r.tty !== tty) {
      return terminalProgramForApp(r.comm);
    }
    p = r.ppid;
  }
  return undefined;
}

type EnvCache = Map<number, { startedAt?: number; env: Env | null }>;
/** One per reader: a test's made-up pids never meet the machine's own. */
const caches = new WeakMap<(pid: number) => Env | null, EnvCache>();
/** Reads per periodic sample. A daemon's first sample meets every process at once; the rest are read on later samples. */
const READS_PER_SAMPLE = 400;

export type EnvSession = { sessionId: string; via: "tmux" | "background" };

/**
 * A lookup from a process to the session its environment names, for processes
 * outside every session's tree. Two inherited ids are no evidence and are
 * ignored: one the tmux server itself carries (an agent started the server, so
 * every pane inherits it), and anything under this daemon (started from an
 * agent's shell, its children all carry that agent's id).
 */
export function envSessionLookup(snapshot: Map<number, ProcessInfo>, sessions: Map<string, number>, read: (pid: number) => Env | null = readEnv, self = process.pid, budget = READS_PER_SAMPLE): (p: ProcessInfo) => EnvSession | undefined {
  const cache: EnvCache = caches.get(read) ?? new Map();
  caches.set(read, cache);
  for (const pid of cache.keys()) if (!snapshot.has(pid)) cache.delete(pid);
  let reads = 0;
  const env = (pid: number): Env | null => {
    const p = snapshot.get(pid);
    const hit = cache.get(pid);
    if (hit && (hit.startedAt === undefined || p?.startedAt === undefined || Math.abs(hit.startedAt - p.startedAt) <= AGENT_START_JITTER_MS)) return hit.env;
    if (++reads > budget) return null;
    const e = read(pid);
    cache.set(pid, { startedAt: p?.startedAt, env: e });
    return e;
  };
  const under = (p: ProcessInfo, ancestor: number) => {
    const seen = new Set<number>();
    for (let c: ProcessInfo | undefined = p; c && !seen.has(c.pid); c = snapshot.get(c.ppid)) {
      if (c.pid === ancestor) return true;
      seen.add(c.pid);
    }
    return false;
  };
  return (p) => {
    // A tmux server serves every pane on the machine, whoever's shell started it.
    if (/(^|\/)tmux( |$)/.test(p.command ?? "")) return undefined;
    const e = env(p.pid);
    const id = e ? sessionIdFromEnv(e) : null;
    if (!id || !sessions.has(id) || under(p, self)) return undefined;
    const server = Number(e!.TMUX?.split(",")[1]);
    if (server && server !== p.pid) {
      const s = env(server);
      if (s && sessionIdFromEnv(s) === id) return undefined;
    }
    // TMUX is inherited too: a job an agent in a pane backgrounds carries it, yet left the pane.
    return { sessionId: id, via: server && under(p, server) ? "tmux" : "background" };
  };
}
