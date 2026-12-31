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
import { SwapHeldError } from "./herdTake.js";
import { NO_MEMORY_COVERAGE, NO_MEMORY_ENV, NO_MEMORY_LINE, NO_MEMORY_VARS, noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import { STABLE_ENV_MODE, stableLaunchMode, type AgentClientId } from "@codecast/shared/contracts";
import { readSharedConfig } from "./config/sharedConfig.js";
import { defaultConfigDir } from "./config/configDir.js";
export { noMemoryEnvPrefix } from "./agentEnv.js";
import { writeFileAtomic } from "./fsAtomic.js";

/** The server calls a flag read needs, as SyncService has them. */
export type NoMemoryServer = {
  setSessionError?: (conversationId: string, error?: string) => Promise<void>;
  getProjectInfo?: (conversationId: string, opts?: { strict?: boolean }) => Promise<{ no_memory?: boolean | null; execution_protocol_state?: string | null } | null>;
} | null | undefined;

/** What a launch says when the server cannot tell it whether the session runs without memory. */
export const NO_MEMORY_UNKNOWN_TEXT =
  "Not started: the server did not say whether this session runs without memory, and no earlier answer is kept on this machine. Send a message to try again.";

/** What a start_session says when it cannot learn the flag: the start itself is kept, as it was asked, and the first message runs it. */
export const NO_MEMORY_UNKNOWN_START_TEXT =
  "Not started: the server did not say whether this session runs without memory, and no earlier answer is kept on this machine. Its start is kept as it was asked, and the first message starts it once the server answers.";

/** What a trigger run says when the flag of the session that set it cannot be told. */
export const NO_MEMORY_UNKNOWN_RUN_TEXT =
  "Not started: the server did not say whether the session that set this trigger runs without memory, and no earlier answer is kept on this machine.";

// The answers this machine has seen, kept so a launch while the server cannot
// answer can still tell. The flag only ever turns on: a session is born with it,
// or learns it from a parent it links to within its first sync (the server's
// `noMemoryFor`). A session that got its parent after its last launch here and
// comes back during an outage follows the older answer.
const SEEN_FILE = "no-memory-seen.json";
const SEEN_MAX = 5000;
const READ_TTL_MS = 5_000;
const MEMORY_UNKNOWN_RECHECK_MS = 15_000;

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

/** A row's answer, remembered. A row that does not carry the field (an older server) leaves a saved "without memory" standing: the flag only ever turns on. */
function fromRow(conversationId: string, row: { no_memory?: boolean | null }): boolean {
  const answer = row.no_memory === true || (row.no_memory == null && readSeen()[conversationId] === true);
  remember(conversationId, answer);
  return answer;
}

const inFlight = new Map<string, { at: number; answer: Promise<boolean | null> }>();

/**
 * Whether the conversation runs without memory, for the launch about to happen.
 * `known` is a row the caller already read (the resume's own `getProjectInfo`).
 * The order of what answers: a row the server gave, then the answer this machine
 * saved for the conversation, then `fallback` (a saved launch spec that a launch
 * here wrote), then "with memory" for a null row (it also means no access, a
 * token that does not verify, an expired temporary session) or null when the
 * server could not be asked at all. null means the launch must not go ahead,
 * because starting the agent with memory in silence is the one wrong answer. A
 * null row never overwrites a saved answer.
 */
export function launchNoMemory(
  server: NoMemoryServer,
  conversationId: string | undefined | null,
  known?: { no_memory?: boolean | null } | null,
  fallback?: boolean,
): Promise<boolean | null> {
  if (!conversationId) return Promise.resolve(false);
  if (known) return Promise.resolve(fromRow(conversationId, known));
  const held = inFlight.get(conversationId);
  if (held && Date.now() - held.at < READ_TTL_MS) return held.answer;
  const answer = readFlag(server, conversationId, fallback);
  inFlight.set(conversationId, { at: Date.now(), answer });
  void answer.then((a) => { if (a === null) inFlight.delete(conversationId); });
  return answer;
}

async function readFlag(server: NoMemoryServer, conversationId: string, fallback?: boolean): Promise<boolean | null> {
  // No server to ask (the daemon is not signed in) means no row, so nothing runs without memory.
  if (!server?.getProjectInfo) return false;
  // One failed read is often a slow query, so it is asked a second time before anything falls back.
  const read = () => server.getProjectInfo!(conversationId, { strict: true });
  const row = await read().catch(read).catch(() => undefined);
  if (row) return fromRow(conversationId, row);
  const earlier = readSeen()[conversationId];
  if (typeof earlier === "boolean") return earlier;
  if (fallback !== undefined) return fallback;
  return row === null ? false : null;
}

/** What a launch gets from the gate. `config(base)` is the `{ config }` param of a Codex thread: `base` plus the switches, or `{}` when both are empty. */
export interface NoMemoryGate {
  noMemory: boolean;
  env: Record<string, string>;
  args: string[];
  config: (base?: Record<string, unknown>) => { config?: Record<string, unknown> };
  /** Set when the flag could not be told: the launch must not go ahead. */
  refused?: string;
  /** The line that says the session runs without memory, for a Claude launch that no SessionStart hook prints it to (stable mode is off for it): given to Claude as its appended system prompt. */
  line?: string;
  /** The same line as words a typed command line takes (` --append-system-prompt "$(cat file)"`), or "". */
  lineWords: string;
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
  opts: { known?: { no_memory?: boolean | null } | null; quiet?: boolean; fallback?: boolean; hookless?: boolean } = {},
): Promise<NoMemoryGate> {
  const noMemory = await launchNoMemory(server, conversationId, opts.known, opts.fallback);
  if (noMemory !== null) {
    const line = noMemory && opts.hookless && agent === "claude" ? NO_MEMORY_LINE : undefined;
    return { noMemory, env: memoryEnv(agent, noMemory), args: memoryArgs(agent, noMemory), config: threadParams(noMemory), ...(line ? { line } : {}), lineWords: line ? await lineWordsFor(conversationId, line) : "" };
  }
  if (!opts.quiet) reportRefused(server, conversationId, log);
  return { noMemory: false, env: {}, args: [], config: threadParams(false), refused: NO_MEMORY_UNKNOWN_TEXT, lineWords: "" };
}

/**
 * What a start_session reads of the row: the fenced runtime's protocol state and the
 * no-memory flag, from one read. The flag is asked again (a second read) only when the
 * first answered nothing. A start that is coordinator-owned is not gated: it does not start.
 */
export async function startSessionRow(
  server: NoMemoryServer,
  conversationId: string | undefined | null,
  agent: AgentClientId,
  log: (line: string) => void,
  hookless?: boolean,
  asked?: unknown,
): Promise<{ protocolState?: string | null; nm: NoMemoryGate }> {
  const row = conversationId && server?.getProjectInfo ? await server.getProjectInfo(conversationId).catch(() => null) : null;
  if (row?.execution_protocol_state) return { protocolState: row.execution_protocol_state, nm: await gateNoMemory(null, undefined, agent, log) };
  // Quiet: the caller keeps the start (accountStartHold.keepStart) and says why on the session in the words that fit that.
  // `asked`: the flag the start command carried (the server puts it there, an older one does not). The flag only ever
  // turns on, so a true is the answer. A false is only what the row said when the start was queued, so it answers
  // only when the server cannot be asked and nothing is saved: an ordinary session then starts.
  const known = row ?? (asked === true ? { no_memory: true } : null);
  const nm = await gateNoMemory(server, conversationId, agent, log, { known, hookless, quiet: true, ...(asked === false ? { fallback: false } : {}) });
  return { nm: nm.refused ? { ...nm, refused: NO_MEMORY_UNKNOWN_START_TEXT } : nm };
}

/** The line in a 0600 file under the config directory, read back by the typed command line (the door a definition's system prompt uses). */
async function lineWordsFor(conversationId: string | undefined | null, line: string): Promise<string> {
  const { promptFileShellWord } = await import("./launchPrompt.js");
  const dir = path.join(defaultConfigDir(), "agent-prompts");
  return ` --append-system-prompt ${promptFileShellWord(dir, `${conversationId ?? "launch"}-no-memory`, line)}`;
}

/** Say on the session why it was not started. */
export function reportRefused(server: NoMemoryServer, conversationId: string | undefined | null, log: (line: string) => void): void {
  log(`[no-memory] ${String(conversationId).slice(0, 12)}: ${NO_MEMORY_UNKNOWN_TEXT}`);
  if (conversationId) void server?.setSessionError?.(conversationId, NO_MEMORY_UNKNOWN_TEXT).catch(() => {});
}

/**
 * What a resume or a repair throws when the flag cannot be told, once the session has the reason. It is thrown, never
 * answered as `false`: `false` says the transcript is broken, and a repair then writes the server's shortened copy over
 * the whole one kept here. A delivery holds its message on this error and tries again, without spending its retries.
 */
export function memoryUnknownHold(server: NoMemoryServer, conversationId: string | undefined | null, log: (line: string) => void): SwapHeldError {
  reportRefused(server, conversationId, log);
  return new SwapHeldError(NO_MEMORY_UNKNOWN_TEXT, MEMORY_UNKNOWN_RECHECK_MS);
}

/** A repair asks before it touches the transcript, since the resume at its end needs the answer. */
export async function holdRepairUntilMemoryKnown(server: NoMemoryServer, conversationId: string | undefined | null, log: (line: string) => void): Promise<void> {
  if (await launchNoMemory(server, conversationId) === null) throw memoryUnknownHold(server, conversationId, log);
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

/** `args` with `line` added to the last appended system prompt, or as one when there is none. */
export function withLine(args: string[], line: string): string[] {
  const at = args.lastIndexOf("--append-system-prompt");
  if (at < 0 || at === args.length - 1) return [...args, "--append-system-prompt", line];
  return args.map((a, i) => (i === at + 1 ? `${a}\n\n${line}` : a));
}

/**
 * The arguments of a Claude child that a workflow runner starts inline, with the line added when the runner
 * runs without memory and no SessionStart hook prints it (stable mode is off).
 */
export function inlineClaudeArgs(args: string[], caller: NodeJS.ProcessEnv = process.env, configDir: string = defaultConfigDir()): string[] {
  if (caller[NO_MEMORY_ENV] !== "1") return args;
  const hookless = stableLaunchMode(readSharedConfig(configDir)?.stable_mode, { stable_mode: caller[STABLE_ENV_MODE] }) === null;
  return hookless ? withLine(args, NO_MEMORY_LINE) : args;
}

/**
 * `cast exec` inside a session without memory: its child is run on the same terms (the
 * caller's flag is in its environment). `hookless`: no SessionStart hook will print the
 * line to a Claude child (stable mode is off), so it rides its appended system prompt.
 */
export function execWithoutMemory(
  launch: { agent: AgentClientId; binary: string; binaryArgs: string[] },
  caller: NodeJS.ProcessEnv = process.env,
  hookless = false,
): { binary: string; binaryArgs: string[] } {
  if (caller[NO_MEMORY_ENV] !== "1") return { binary: launch.binary, binaryArgs: launch.binaryArgs };
  const { env, args } = noMemorySwitches(launch.agent);
  // The print mode's subcommand (codex exec) stays first: the switches are its options.
  const sub = launch.agent === "codex" ? 1 : 0;
  const own = [...launch.binaryArgs.slice(0, sub), ...args, ...launch.binaryArgs.slice(sub)];
  const binaryArgs = hookless && launch.agent === "claude" ? withLine(own, NO_MEMORY_LINE) : own;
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

/** A scheduled run takes the flag of the session that set its trigger (none when the trigger has no session), the one the server names too (convex lib/noMemoryDecide.ts triggerSession). */
export function triggerRunMemory(
  server: NoMemoryServer,
  triggerConversationId: string | undefined | null,
  agent: AgentClientId,
  log: (line: string, level?: "warn" | "error") => void,
  hookless?: boolean,
): Promise<NoMemoryGate> {
  // The run fails with its own words (nobody is there to send a message), and the session that set the trigger is not marked failed for it.
  return gateNoMemory(server, triggerConversationId, agent, log, { quiet: true, hookless }).then((gate) => gate.refused ? { ...gate, refused: NO_MEMORY_UNKNOWN_RUN_TEXT } : gate);
}

/** What a workflow run says when the flag of its own session cannot be told. */
export const NO_MEMORY_UNKNOWN_WORKFLOW_TEXT =
  "Not started: the server did not say whether this run's session runs without memory, and no earlier answer is kept on this machine. Start the run again if it does not start by itself.";

/**
 * The environment of a workflow runner's pane. The runner starts agents inline (a
 * `claude --print` node, a runtime spawn) and a station through `cast spawn`, which the
 * daemon gates by the station's own row. The inline ones read no row, so the runner itself
 * runs on the flag of the run's own session (the primary one, a child of whoever started
 * the run): every agent's switches, and the flag that the start block and `cast exec` read.
 * `refused` when the flag cannot be told, which a run that could not be read (null) is too, and the runner must not start.
 */
export async function runnerMemoryEnv(
  server: NoMemoryServer,
  run: { primary_conversation_id?: string | null } | null,
  log: (line: string) => void,
): Promise<{ env: Record<string, string>; refused?: string }> {
  const noMemory = run ? await launchNoMemory(server, run.primary_conversation_id) : null;
  if (noMemory === null) {
    log(`[no-memory] session ${String(run?.primary_conversation_id ?? "unread").slice(0, 12)}: ${NO_MEMORY_UNKNOWN_WORKFLOW_TEXT}`);
    return { env: {}, refused: NO_MEMORY_UNKNOWN_WORKFLOW_TEXT };
  }
  if (!noMemory) return { env: {} };
  return { env: Object.assign({}, ...(Object.keys(NO_MEMORY_COVERAGE) as AgentClientId[]).map((a) => noMemorySwitches(a).env)) };
}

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
  // A host revived from its saved spec: the spec was written by a launch here, so it is the last word when the server cannot be asked and nothing else is saved.
  const gate = await gateNoMemory(server, conversationId, agent, log, { fallback: saved[NO_MEMORY_ENV] === "1" });
  if (gate.refused) throw new Error(gate.refused);
  return { ...Object.fromEntries(Object.entries(saved).filter(([k]) => !NO_MEMORY_VARS.includes(k))), ...gate.env };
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
/** `launches`: how many launch primitives the function holds (the guard counts them). A new one added to it fails the guard until someone has read it and changed the number. */
export interface LaunchPath { file: string; fn: string; decision: LaunchDecision; launches: number; why: string }
export const LAUNCH_PATHS: readonly LaunchPath[] = [
  { file: "daemon.ts", fn: "executeRemoteCommand", decision: "applies", launches: 2, why: "start_session: tmux for every client, the Claude SDK host, and the Codex fork (its Codex thread is codexThreadStart.ts, below); cloud and remote machines run this same command" },
  { file: "daemon.ts", fn: "startClaudeSdkSession", decision: "exempt", launches: 1, why: "the SDK host's env arrives in stableEnvVars from executeRemoteCommand and startSdkResumed, both listed here; a host revived from its saved spec asks again through the backend's launchEnv dep" },
  { file: "daemon.ts", fn: "startGrokDirectSession", decision: "applies", launches: 1, why: "Grok's direct host" },
  { file: "daemon.ts", fn: "switchConversationBackend", decision: "exempt", launches: 0, why: "a backend switch starts the other backend through startSdkResumed (the SDK host) or autoResumeSessionInner (a pane), and each asks again" },
  { file: "daemon.ts", fn: "startSdkResumed", decision: "applies", launches: 0, why: "a resume, a fork or a backend switch in an SDK host (claudeSdk/forkHost.ts through sdkResumeDeps) asks the row and hands the switches to the host" },
  { file: "daemon.ts", fn: "buildResumeEnvPrefix", decision: "applies", launches: 1, why: "the env of every tmux resume line (revive, account switch, agent switch, herdr)" },
  { file: "daemon.ts", fn: "resumeLaunchLine", decision: "applies", launches: 1, why: "the line a resume types, with the flag read for it" },
  { file: "daemon.ts", fn: "autoResumeSessionInner", decision: "applies", launches: 0, why: "the resume of a session in a pane, for every client" },
  { file: "daemon.ts", fn: "rehydratePersistedAppServerThreads", decision: "applies", launches: 1, why: "a Codex thread resumed after a restart" },
  { file: "daemon.ts", fn: "codexThreadLastTurn", decision: "applies", launches: 1, why: "asks a Codex thread how its last turn went after a restart, by a resume that leaves the thread loaded" },
  { file: "codexThreadStart.ts", fn: "createCodexThread", decision: "applies", launches: 1, why: "the Codex thread of a start_session (the row's flag) and of a trigger's run under a Codex profile (the flag of the session that set the trigger): the caller must pass it" },
  { file: "daemon.ts", fn: "recoverBlankCodexForDelivery", decision: "applies", launches: 1, why: "a Codex thread started blank for a delivery" },
  { file: "daemon.ts", fn: "launchBlankAgentPane", decision: "applies", launches: 1, why: "a blank pane for a delivery or a resume with nothing to resume" },
  { file: "daemon.ts", fn: "main", decision: "refuses", launches: 0, why: "the fenced execution runtime (CODECAST_FENCED_EXECUTION_V1, off by default) refuses a session without memory before any effect" },
  { file: "daemon.ts", fn: "resolveCodexPermissionDefaults", decision: "exempt", launches: 0, why: "only reads the permission defaults, launches nothing" },
  { file: "taskScheduler.ts", fn: "executeTask", decision: "applies", launches: 1, why: "a trigger run is a child of the session that set the trigger and takes its flag" },
  { file: "execCommand.ts", fn: "resolveLaunch", decision: "applies", launches: 0, why: "cast exec runs its child on the caller's terms (the caller's env names the flag)" },
  { file: "execution/drivers/codexAppServer.ts", fn: "start", decision: "exempt", launches: 1, why: "reached only through the fenced runtime, which daemon.ts main wraps with guardStarts (the entry above)" },
  { file: "agents/runtime.ts", fn: "spawn", decision: "exempt", launches: 2, why: "a workflow runner's inline agent has no row of its own and takes the flag of its run's session from the runner's env (daemon.ts launchWorkflowRun puts it there): Codex gets its switches in codexExecArgs, a tmux pane in tmuxPaneCommand" },
  { file: "agents/runtime.ts", fn: "claudeArgv", decision: "exempt", launches: 1, why: "puts the argv of the runner's inline Claude (ClaudeCodeRuntime.spawn, paneCommand) on the launch account: Claude inherits the runner's env, and both callers pass their arguments through inlineClaudeArgs for the line" },
  { file: "index.ts", fn: "launchCodex", decision: "exempt", launches: 1, why: "cast codex resumes in the person's own terminal; no server row, so it starts as today" },
  { file: "claudeWrapper.ts", fn: "runClaudeWrapper", decision: "exempt", launches: 2, why: "cast claude is the person's own terminal; no server row, so it starts as today" },
  { file: "delivery/spawnAgentTmux.ts", fn: "spawnAgentTmux", decision: "exempt", launches: 0, why: "the pane primitive; its caller (the task scheduler) puts the switches in the command" },
  { file: "workflow/runResume.ts", fn: "startRunPane", decision: "exempt", launches: 0, why: "starts the runner, which is not an agent: the env it is given comes from the entry below, and its stations start through /cli/spawn and so through start_session" },
  { file: "daemon.ts", fn: "launchWorkflowRun", decision: "applies", launches: 0, why: "every start of a runner (a run_workflow command, the resume sweep) asks for the flag of the run's own session and gives the runner every agent's switches" },
  { file: "subscriptionCall.ts", fn: "subscriptionModelCall", decision: "exempt", launches: 1, why: "one model call with no tools in a private config dir that holds no memory, settings or hooks, and no session row to carry a flag" },
  { file: "workflow/runner.ts", fn: "executeAgent", decision: "applies", launches: 1, why: "the runner's inline Claude node runs on the runner's env and gets the line when no hook prints it (inlineClaudeArgs)" },
];
