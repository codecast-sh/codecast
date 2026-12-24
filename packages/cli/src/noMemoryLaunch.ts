// A session started without memory (docs/architecture/no-memory.md): what the
// daemon does at every launch of one. Loaded on demand (dynamic import), never
// from the boot graph.
//
// The flag is the server row's (`conversations.no_memory`, fixed at birth) and
// is read at each launch, never carried from the first start command: a resume,
// a revive after a crash or reboot, an account switch, a backend or agent switch
// and a fork each ask again, through the answer every launch already reads
// (`conversations:getProjectInfo`). The switches the agent gets are the shared
// table's (shared/contracts/noMemoryLaunch.ts), given per launch and never
// written into the person's own config.
import fs from "fs";
import path from "path";
import { NO_MEMORY_COVERAGE, NO_MEMORY_ENV, noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import type { AgentClientId } from "@codecast/shared/contracts";
import { defaultConfigDir } from "./config/configDir.js";
export { noMemoryEnvPrefix } from "./agentEnv.js";
import { writeFileAtomic } from "./fsAtomic.js";

/** The server calls a flag read needs, as SyncService has them. */
export type NoMemoryServer = {
  setSessionError?: (conversationId: string, error?: string) => Promise<void>;
  getProjectInfo?: (conversationId: string, opts?: { strict?: boolean }) => Promise<{ no_memory?: boolean | null } | null>;
} | null | undefined;

/** What a launch says when the server cannot tell it whether the session runs without memory. */
export const NO_MEMORY_UNKNOWN_TEXT =
  "Not started: the server did not say whether this session runs without memory, and no earlier answer is kept on this machine. It starts when the server answers.";

// The answers this machine has seen, kept so a resume while the server is
// unreachable can still tell. Sound because the flag never changes after the
// session is created.
const SEEN_FILE = "no-memory-seen.json";
const SEEN_MAX = 5000;
const READ_TTL_MS = 5_000;

function seenFile(): string { return path.join(defaultConfigDir(), SEEN_FILE); }

function readSeen(): Record<string, boolean> {
  try { return JSON.parse(fs.readFileSync(seenFile(), "utf-8")) as Record<string, boolean>; } catch { return {}; }
}

function remember(conversationId: string, noMemory: boolean): void {
  try {
    const seen = readSeen();
    if (seen[conversationId] === noMemory) return;
    delete seen[conversationId];
    seen[conversationId] = noMemory;
    const keys = Object.keys(seen);
    for (const k of keys.slice(0, Math.max(0, keys.length - SEEN_MAX))) delete seen[k];
    fs.mkdirSync(path.dirname(seenFile()), { recursive: true, mode: 0o700 });
    writeFileAtomic(seenFile(), JSON.stringify(seen), { mode: 0o600 });
  } catch {
    // The memory of answers is a convenience; the launch does not depend on writing it.
  }
}

const inFlight = new Map<string, { at: number; answer: Promise<boolean | null> }>();

/**
 * Whether the conversation runs without memory, for the launch about to happen.
 * `known` is a row the caller already read (the resume's own `getProjectInfo`).
 * true / false: the server's answer. null: it cannot be told (server unreachable
 * and no earlier answer kept): the launch must not go ahead, because starting the
 * agent with memory in silence is the one wrong answer. A conversation the server
 * has no row for (a person's own terminal session) runs with memory, as today.
 */
export function launchNoMemory(
  server: NoMemoryServer,
  conversationId: string | undefined | null,
  known?: { no_memory?: boolean | null } | null,
): Promise<boolean | null> {
  if (!conversationId) return Promise.resolve(false);
  if (known) {
    const answer = known.no_memory === true;
    remember(conversationId, answer);
    return Promise.resolve(answer);
  }
  const held = inFlight.get(conversationId);
  if (held && Date.now() - held.at < READ_TTL_MS) return held.answer;
  const answer = readFlag(server, conversationId);
  inFlight.set(conversationId, { at: Date.now(), answer });
  void answer.then((a) => { if (a === null) inFlight.delete(conversationId); });
  return answer;
}

async function readFlag(server: NoMemoryServer, conversationId: string): Promise<boolean | null> {
  // No server to ask (the daemon is not signed in) means no row, so nothing runs without memory.
  if (!server?.getProjectInfo) return false;
  try {
    const row = await server.getProjectInfo(conversationId, { strict: true });
    if (!row) return false;
    const answer = row.no_memory === true;
    remember(conversationId, answer);
    return answer;
  } catch {
    // Fall through to what this machine saw before.
  }
  const earlier = readSeen()[conversationId];
  return typeof earlier === "boolean" ? earlier : null;
}

/** What a launch gets from the gate. `config(base)` is the `{ config }` param of a Codex thread: `base` plus the switches, or `{}` when both are empty. */
export interface NoMemoryGate {
  noMemory: boolean;
  env: Record<string, string>;
  args: string[];
  config: (base?: Record<string, unknown>) => { config?: Record<string, unknown> };
  /** Set when the flag could not be told: the launch must not go ahead. */
  refused?: string;
}

const threadParams = (noMemory: boolean): NoMemoryGate["config"] => (base) => {
  const config = memoryThreadConfig(noMemory, base);
  return config ? { config } : {};
};

/**
 * The flag for a launch with what the agent gets for it, or the refusal when the
 * flag cannot be told: the session gets the error on its row (so the person sees
 * why nothing started) unless `quiet`, for a launch that may still find its agent
 * already running and report then (`reportRefused`). `env` and `args` are empty
 * for a session with memory, so a launch merges them unconditionally.
 */
export async function gateNoMemory(
  server: NoMemoryServer,
  conversationId: string | undefined | null,
  agent: AgentClientId,
  log: (line: string) => void,
  opts: { known?: { no_memory?: boolean | null } | null; quiet?: boolean } = {},
): Promise<NoMemoryGate> {
  const noMemory = await launchNoMemory(server, conversationId, opts.known);
  if (noMemory !== null) return { noMemory, env: memoryEnv(agent, noMemory), args: memoryArgs(agent, noMemory), config: threadParams(noMemory) };
  if (!opts.quiet) reportRefused(server, conversationId, log);
  return { noMemory: false, env: {}, args: [], config: threadParams(false), refused: NO_MEMORY_UNKNOWN_TEXT };
}

/** Say on the session why it was not started. */
export function reportRefused(server: NoMemoryServer, conversationId: string | undefined | null, log: (line: string) => void): void {
  log(`[no-memory] ${String(conversationId).slice(0, 12)}: ${NO_MEMORY_UNKNOWN_TEXT}`);
  if (conversationId) void server?.setSessionError?.(conversationId, NO_MEMORY_UNKNOWN_TEXT).catch(() => {});
}

/** The environment variables an agent gets, as a record (a host's env) or `{}` for a session with memory. */
export function memoryEnv(agent: AgentClientId, noMemory: boolean): Record<string, string> {
  return noMemory ? noMemorySwitches(agent).env : {};
}

/** Extra launch arguments (Codex's `-c`), or none. */
export function memoryArgs(agent: AgentClientId, noMemory: boolean): string[] {
  return noMemory ? noMemorySwitches(agent).args : [];
}

/** `config` for a Codex thread: what the thread already carries plus the memory switches. */
export function memoryThreadConfig(noMemory: boolean, config?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!noMemory) return config;
  return { ...config, ...noMemorySwitches("codex").threadConfig };
}

/** `cast exec` inside a session without memory: its child is run on the same terms (the caller's flag is in its environment). */
export function execWithoutMemory(
  launch: { agent: AgentClientId; binary: string; binaryArgs: string[] },
  caller: NodeJS.ProcessEnv = process.env,
): { binary: string; binaryArgs: string[] } {
  if (caller[NO_MEMORY_ENV] !== "1") return { binary: launch.binary, binaryArgs: launch.binaryArgs };
  const { env, args } = noMemorySwitches(launch.agent);
  // The print mode's subcommand (codex exec) stays first: the switches are its options.
  const sub = launch.agent === "codex" ? 1 : 0;
  const binaryArgs = [...launch.binaryArgs.slice(0, sub), ...args, ...launch.binaryArgs.slice(sub)];
  return { binary: "env", binaryArgs: [...Object.entries(env).map(([k, v]) => `${k}=${v}`), launch.binary, ...binaryArgs] };
}

/** The fenced runtime (off unless CODECAST_FENCED_EXECUTION_V1 is set) gives its drivers no switches yet, so it does not start a session without memory. */
export async function fencedStartRefusal(
  server: NoMemoryServer,
  conversationId: string | undefined,
  log: (line: string) => void,
): Promise<{ code: string; message: string } | undefined> {
  const noMemory = await launchNoMemory(server, conversationId);
  if (noMemory === false) return undefined;
  log(`[no-memory] ${String(conversationId).slice(0, 12)}: the fenced runtime does not start it`);
  return noMemory === null
    ? { code: "NO_MEMORY_UNKNOWN", message: NO_MEMORY_UNKNOWN_TEXT }
    : { code: "NO_MEMORY_UNSUPPORTED", message: "This session runs without memory, and the fenced execution runtime cannot start it that way yet." };
}

/** A scheduled run takes the flag of the session that set its trigger (none when the trigger has no session). */
export function triggerRunMemory(
  server: NoMemoryServer,
  originatingConversationId: string | undefined | null,
  agent: AgentClientId,
  log: (line: string, level?: "warn" | "error") => void,
): Promise<NoMemoryGate> {
  return gateNoMemory(server, originatingConversationId, agent, log);
}

/** Every variable any agent's switches set: a revived host's saved env is cleaned of them before the row's answer is applied. */
const SWITCH_VARS = new Set<string>([NO_MEMORY_ENV, ...(Object.keys(NO_MEMORY_COVERAGE) as AgentClientId[]).flatMap((a) => Object.keys(NO_MEMORY_COVERAGE[a].env ?? {}))]);

/**
 * The environment a new SDK host starts with when it takes a session up again
 * (a host that died, a reboot): the saved launch spec's, with the switches
 * taken from the row now and not from the first start. Throws when the row
 * cannot be read and nothing earlier is kept.
 */
export async function reviveEnv(
  server: NoMemoryServer,
  conversationId: string,
  agent: AgentClientId,
  saved: Record<string, string>,
  log: (line: string) => void,
): Promise<Record<string, string>> {
  const gate = await gateNoMemory(server, conversationId, agent, log);
  if (gate.refused) throw new Error(gate.refused);
  return { ...Object.fromEntries(Object.entries(saved).filter(([k]) => !SWITCH_VARS.has(k))), ...gate.env };
}

/**
 * Every place the daemon (or a command it runs for an agent) launches an agent
 * session, and what it does with the flag. `noMemoryLaunch.guard.test.ts` finds
 * the launch primitives in the source and fails on one that is not listed here,
 * and on a path that says "applies" but does not call this module.
 *   applies: reads the flag at the launch and gives the agent its switches and its start block.
 *   refuses: a session without memory is not launched here, and says why.
 *   exempt: not a session of someone's agent (the person's own terminal, a utility pane), or the same code as another path.
 */
export type LaunchDecision = "applies" | "refuses" | "exempt";
export interface LaunchPath { file: string; fn: string; decision: LaunchDecision; why: string }
export const LAUNCH_PATHS: readonly LaunchPath[] = [
  { file: "daemon.ts", fn: "executeRemoteCommand", decision: "applies", why: "start_session: tmux for every client, the Claude SDK host, the Codex thread, and the Codex fork; cloud and remote machines run this same command" },
  { file: "daemon.ts", fn: "startClaudeSdkSession", decision: "exempt", why: "the SDK host's env arrives in stableEnvVars from executeRemoteCommand and switchConversationBackend, both listed here; a host revived from its saved spec asks again through the backend's launchEnv dep" },
  { file: "daemon.ts", fn: "startGrokDirectSession", decision: "applies", why: "Grok's direct host" },
  { file: "daemon.ts", fn: "switchConversationBackend", decision: "applies", why: "a backend switch asks again and hands the switches to the other backend" },
  { file: "daemon.ts", fn: "buildResumeEnvPrefix", decision: "applies", why: "the env of every tmux resume line (revive, account switch, agent switch, herdr)" },
  { file: "daemon.ts", fn: "resumeLaunchLine", decision: "applies", why: "the line a resume types, with the flag read for it" },
  { file: "daemon.ts", fn: "autoResumeSessionInner", decision: "applies", why: "the resume of a session in a pane, for every client" },
  { file: "daemon.ts", fn: "rehydratePersistedAppServerThreads", decision: "applies", why: "a Codex thread resumed after a restart" },
  { file: "daemon.ts", fn: "recoverBlankCodexForDelivery", decision: "applies", why: "a Codex thread started blank for a delivery" },
  { file: "daemon.ts", fn: "launchBlankAgentPane", decision: "applies", why: "a blank pane for a delivery or a resume with nothing to resume" },
  { file: "daemon.ts", fn: "main", decision: "refuses", why: "the fenced execution runtime (CODECAST_FENCED_EXECUTION_V1, off by default) refuses a session without memory before any effect" },
  { file: "daemon.ts", fn: "resolveCodexPermissionDefaults", decision: "exempt", why: "only reads the permission defaults, launches nothing" },
  { file: "taskScheduler.ts", fn: "executeTask", decision: "applies", why: "a trigger run is a child of the session that set the trigger and takes its flag" },
  { file: "execCommand.ts", fn: "resolveLaunch", decision: "applies", why: "cast exec runs its child on the caller's terms (the caller's env names the flag)" },
  { file: "execution/drivers/codexAppServer.ts", fn: "start", decision: "exempt", why: "reached only through the fenced runtime, which daemon.ts main wraps with guardStarts (the entry above)" },
  { file: "agents/runtime.ts", fn: "spawn", decision: "exempt", why: "a workflow station or defined-agent run has a run id and no session row, so there is no flag to ask; its agent keeps its own notes (a limit, in docs/architecture/no-memory.md)" },
  { file: "index.ts", fn: "launchCodex", decision: "exempt", why: "cast codex resumes in the person's own terminal; no server row, so it starts as today" },
  { file: "claudeWrapper.ts", fn: "runClaudeWrapper", decision: "exempt", why: "cast claude is the person's own terminal; no server row, so it starts as today" },
  { file: "delivery/spawnAgentTmux.ts", fn: "spawnAgentTmux", decision: "exempt", why: "the pane primitive; its caller (the task scheduler) puts the switches in the command" },
  { file: "workflow/runResume.ts", fn: "startRunPane", decision: "exempt", why: "a workflow runner is not an agent; its stations start through /cli/spawn and so through start_session" },
];
