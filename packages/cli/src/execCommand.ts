// `cast exec` — print mode for every agent harness.
//
// The scripting analog of `claude -p`: run a prompt, print the result, exit.
// Unified flags (agent, model, effort, permission, output format, resume) map
// onto each client's native headless form via buildPrintArgs. This is NOT
// `cast spawn` (inbox, fire-and-forget), NOT `cast ask` (history search), and
// NOT `cast claude` (raw pass-through to one binary).
//
// Three shapes on one launcher:
//   cast exec "prompt"                       one run, streamed to the terminal
//   cast exec -j 4 "a" "b" "c"               each prompt its own run, 4 at a time
//   cast exec --chain implement "task"       a chain: each step's output feeds the next
// `--as <definition>` runs any of them as a named agent definition (client,
// model, effort, tools, system prompt); explicit flags override the definition.
//
// A single run streams and needs no codecast auth. Parallel and chain runs
// capture each child's stdout so results can be collected and handed on;
// progress goes to stderr and the results to stdout. `--as` and `--chain`
// read the workspace's definitions, so they need `cast auth`.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Command } from "commander";
import { placeTranscriptOrProblem } from "./transcriptCopies.js";
import {
  AGENT_CLIENTS, LOCAL_AGENT_CLIENTS, STABLE_ENV_MODE, stableLaunchMode,
  AGENT_MODEL_CONFIG,
  parseExecutionAgentClientId,
  renderChainStepPrompt,
  resolveAgentLaunch,
  type AgentChainSpec,
  type AgentClientId,
  type AgentDefinitionSpec,
} from "@codecast/shared/contracts";
import { readSharedConfig } from "./config/sharedConfig.js";
import { expandStdinArgs, readStdinBody } from "./sendBody.js";
import {
  buildPrintArgs,
  formatPrintCommand,
  getConfiguredAgentArgs,
  getDefaultParamFlags,
  getPermissionFlags,
  launchBinary,
  permissionFlagsForMode,
  resolvePrintModelAlias,
  type PrintOutputFormat,
} from "./launchCommand.js";
import { definitionLaunchFlags, describeDropped } from "./agentLaunch.js";
import { spawn, whichBin } from "./proc.js";
import { type GroupDeps } from "./commandGroups.js";
import { commandGroup } from "./commandGroupLookup.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readAuthConfig } from "./config/readAuthConfig.js";
import { apiPost } from "./castApi.js";
import { countingSemaphore } from "./semaphore.js";
import { sessionIdFromEnv } from "./sessionIdentity.js";
import { declareSpawnParent } from "./spawnParents.js";
import {
  compileChainWorkflow,
  compileParallelWorkflow,
  resultPreview,
  startRecordedRun,
  unrecordedRun,
  type RecordedRun,
} from "./workflow/chainWorkflow.js";
import { execWithoutMemory } from "./noMemoryLaunch.js";

const CONFIG_DIR = defaultConfigDir();
const AGENT_NAMES = Object.keys(LOCAL_AGENT_CLIENTS).join(", ");

export interface ResolveExecPromptDeps {
  stdinIsTTY: boolean;
  readStdin: () => string;
}

/**
 * Prompt from args, `-` (stdin body), or a piped stdin when no arg was given.
 * When a prompt arg is present AND stdin is piped, the child inherits stdin so
 * `cat file | cast exec "summarize"` works the way `claude -p` does.
 */
export function resolveExecPrompt(
  parts: string[],
  deps: ResolveExecPromptDeps,
): { prompt: string; inheritStdin: boolean } {
  const hasDash = parts.some((p) => p === "-");
  const expanded = expandStdinArgs(parts, hasDash ? deps.readStdin : () => "");
  const joined = expanded.map((p) => p.trim()).filter((p) => p && p !== "-").join(" ").trim();
  if (hasDash) return { prompt: joined, inheritStdin: false };
  if (joined) return { prompt: joined, inheritStdin: !deps.stdinIsTTY };
  if (!deps.stdinIsTTY) {
    return { prompt: stripOneTrailingNewline(deps.readStdin()), inheritStdin: false };
  }
  return { prompt: "", inheritStdin: false };
}

/** Parallel mode: every positional is its own prompt (`-` sections included). */
export function resolveExecPrompts(parts: string[], deps: ResolveExecPromptDeps): string[] {
  const hasDash = parts.some((p) => p === "-");
  const expanded = expandStdinArgs(parts, hasDash ? deps.readStdin : () => "");
  const prompts = expanded.map((p) => p.trim()).filter(Boolean);
  if (prompts.length === 0 && !deps.stdinIsTTY) {
    const body = stripOneTrailingNewline(deps.readStdin());
    return body.split(/\r?\n---\r?\n/).map((p) => p.trim()).filter(Boolean);
  }
  return prompts;
}

function stripOneTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

/** `30s` / `2m` / `10m` / a bare number of seconds. */
export function parseExecTimeout(input: string): number | undefined {
  const trimmed = input.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10) * 1000;
  const match = trimmed.match(/^(\d+)\s*(s|sec|m|min|h|hr|hour)s?$/);
  if (!match) return undefined;
  const num = parseInt(match[1], 10);
  const unit = match[2][0];
  if (unit === "s") return num * 1000;
  if (unit === "m") return num * 60 * 1000;
  if (unit === "h") return num * 60 * 60 * 1000;
  return undefined;
}

export function parseOutputFormat(raw: string | undefined): PrintOutputFormat | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "text" || v === "json" || v === "stream-json") return v;
  return undefined;
}

export interface ChildResult {
  code: number;
  /** Captured stdout; empty when the child inherited the terminal. */
  output: string;
}

export interface RunChildOptions {
  cwd: string;
  timeoutMs?: number;
  inheritStdin: boolean;
  capture?: boolean;
  onChunk?: (text: string) => void;
  /** Sees every stdout and stderr chunk. Without `capture` the child's output is
   *  piped through to this process's own streams so it can be read on the way. */
  watchOutput?: (text: string) => void;
}

/** How a resolved print command is started. The default spawns the binary; a
 *  test hands in a fake so the chain's recording can be checked without an
 *  agent on PATH. */
export type ChildLauncher = (binary: string, args: string[], opts: RunChildOptions) => Promise<ChildResult>;

function runChild(binary: string, args: string[], opts: RunChildOptions): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const piped = opts.capture || !!opts.watchOutput;
    const child = spawn(binary, args, {
      cwd: opts.cwd,
      stdio: [opts.inheritStdin ? "inherit" : "ignore", piped ? "pipe" : "inherit", piped ? "pipe" : "inherit"],
    });
    const chunks: string[] = [];
    if (piped) {
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (d: string) => {
        opts.watchOutput?.(d);
        if (!opts.capture) return void process.stdout.write(d);
        chunks.push(d);
        opts.onChunk?.(d);
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => {
        opts.watchOutput?.(d);
        if (!opts.capture) return void process.stderr.write(d);
        opts.onChunk?.(d);
      });
    }
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, opts.timeoutMs)
      : null;
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      const output = chunks.join("");
      if (timedOut) {
        process.stderr.write(`cast exec: timed out after ${opts.timeoutMs}ms\n`);
        resolve({ code: 124, output });
        return;
      }
      if (signal) resolve({ code: 1, output });
      else resolve({ code: code ?? 1, output });
    });
  });
}

// ─── One launch, fully resolved ─────────────────────────────────────────────

export interface ExecFlags {
  agent?: AgentClientId;
  model?: string;
  effort?: string;
  outputFormat?: PrintOutputFormat;
  permissionMode?: string;
  resumeId?: string;
  continueLast?: boolean;
  maxTurns?: number;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  jsonSchema?: string;
  bare?: boolean;
  isolated?: boolean;
  /** Answer from the prompt alone (ANSWER_ONLY_ARGS): claude with no tools, whatever the person's setup allows. */
  answerOnly?: boolean;
}

// ─── --answer-only ──────────────────────────────────────────────────────────
//
// The agent answers from the prompt alone, for prompts that may come from
// someone else (an installed app's cast.app.agent.ask, whose page anyone may
// have written). What it can do must not follow the person's own setup: their
// configured agent args, their default params and their claude settings'
// defaultMode (auto, bypassPermissions) would otherwise apply, and with them
// commands and file reads a page could steer by prompt injection. So it runs
// claude with no built-in tools and no MCP servers, in dontAsk, and ignores
// configured args, default params and agent definitions. A claude that does
// not know these flags refuses to start, which fails closed.
export const ANSWER_ONLY_PERMISSION = "--permission-mode dontAsk";
export const ANSWER_ONLY_ARGS = ["--strict-mcp-config", "--tools", ""];

/** Why `--answer-only` cannot run as asked, or null. */
export function answerOnlyProblem(agent: AgentClientId, flags: ExecFlags, definition: AgentDefinitionSpec | undefined): string | null {
  if (agent !== "claude") return `--answer-only runs claude, not ${agent}`;
  if (definition) return "--answer-only does not combine with --as: a definition brings its own flags";
  if (flags.resumeId || flags.continueLast) return "--answer-only starts a fresh run; it does not resume one";
  return null;
}

interface ResolvedLaunch {
  agent: AgentClientId;
  /** The agent's own binary, which must be there. */
  agentBinary: string;
  /** What is started: the same, or `env` with the switches of a session without memory in front of it. */
  binary: string;
  binaryArgs: string[];
  warnings: string[];
  /** The session id the child was told to use, when its client takes one. */
  childSessionId?: string;
  /** The session a `--resume` continues. */
  resumeId?: string;
}

/** Flags + an optional definition -> the binary and argv. Explicit flags win
 *  over the definition; the definition wins over the surface default. */
function resolveLaunch(prompt: string, flags: ExecFlags, definition: AgentDefinitionSpec | undefined, fallbackAgent: AgentClientId): ResolvedLaunch {
  const resolved = resolveAgentLaunch(definition, { agent: flags.agent, model: flags.model, effort: flags.effort }, fallbackAgent);
  const agent = resolved.agent;
  const warnings: string[] = [];
  const efforts = (AGENT_MODEL_CONFIG[agent]?.efforts ?? []) as readonly string[];
  const effort = resolved.effort;
  if (effort && efforts.length > 0 && !efforts.includes(effort)) {
    throw new Error(`Unknown --effort "${effort}" for ${agent}. Use: ${efforts.join(", ")}`);
  }
  if (effort && efforts.length === 0) warnings.push(`${agent} has no effort flag; ignoring --effort`);

  const defFlags = definition ? definitionLaunchFlags(resolved, agent) : undefined;
  if (definition) {
    const dropped = describeDropped(definition.name, defFlags!.dropped);
    if (dropped) warnings.push(dropped);
  }

  if (flags.answerOnly) {
    const problem = answerOnlyProblem(agent, flags, definition);
    if (problem) throw new Error(problem);
  }
  const config = readSharedConfig(CONFIG_DIR);
  const configuredArgs = flags.answerOnly ? "" : getConfiguredAgentArgs(agent, config);
  const permFlags = flags.answerOnly
    ? ANSWER_ONLY_PERMISSION
    : flags.permissionMode
      ? permissionFlagsForMode(agent, flags.permissionMode, configuredArgs)
      : getPermissionFlags(agent, config);

  const appendParts = [defFlags?.appendSystemPrompt, flags.appendSystemPrompt].filter(Boolean) as string[];
  const childSessionId = agent === "claude" && !flags.resumeId && !flags.continueLast ? randomUUID() : undefined;
  const { binaryArgs, ignored } = buildPrintArgs({
    agentType: agent,
    prompt,
    configuredArgs,
    permFlags,
    defaultFlags: flags.answerOnly ? null : getDefaultParamFlags(agent, config),
    modelAlias: resolvePrintModelAlias(agent, resolved.model),
    requestedEffort: effort && efforts.length > 0 ? effort : undefined,
    outputFormat: flags.outputFormat,
    resumeId: flags.resumeId,
    continueLast: flags.continueLast,
    maxTurns: flags.maxTurns,
    systemPrompt: flags.systemPrompt ?? defFlags?.systemPrompt,
    appendSystemPrompt: appendParts.length ? appendParts.join("\n\n") : undefined,
    jsonSchema: flags.jsonSchema,
    bare: flags.bare,
    worktree: flags.isolated || resolved.isolated ? true : undefined,
    autoApprove: flags.permissionMode !== "default",
    extraArgs: flags.answerOnly ? ANSWER_ONLY_ARGS : defFlags?.args,
    assignedClaudeSessionId: childSessionId,
  });
  for (const flag of ignored) warnings.push(`${agent} does not support ${flag}; ignoring`);
  // Run inside a session without memory, the child runs on the same terms (the caller's environment names it).
  const agentBinary = launchBinary(agent);
  return { agent, agentBinary, ...execWithoutMemory({ agent, binary: agentBinary, binaryArgs }, process.env, stableLaunchMode(config?.stable_mode, { stable_mode: process.env[STABLE_ENV_MODE] }) === null), warnings, childSessionId, resumeId: flags.resumeId };
}

// Codex picks its own thread id and prints it as it starts: `session id: <id>`
// in the stderr header, or a `thread.started` event on stdout under --json.
const CODEX_SESSION_ID = /(?:^|\n)session id: ([A-Za-z0-9-]+)|"type":"thread\.started","thread_id":"([A-Za-z0-9-]+)"/;

function announcesSessionId(agent: AgentClientId): boolean {
  return agent === "codex";
}

/** The session id a child announces in its own output, for clients that cannot
 *  be told one up front. */
export function announcedSessionId(agent: AgentClientId, text: string): string | null {
  if (!announcesSessionId(agent)) return null;
  const m = CODEX_SESSION_ID.exec(text);
  return m ? (m[1] ?? m[2]) : null;
}

/** Start a resolved launch. The child is declared as the calling session's own,
 *  so the daemon nests it under that session instead of filing it as a loose
 *  inbox card, even when the child exits before the daemon can walk its process
 *  ancestry (a run that fails on auth in a second). A client told its session id
 *  is declared before it starts; one that picks its own is declared the moment
 *  it prints the id. */
export function startLaunch(
  launch: Pick<ResolvedLaunch, "agent" | "binary" | "binaryArgs" | "childSessionId" | "resumeId">,
  opts: RunChildOptions,
  start: ChildLauncher = runChild,
  callerSessionId: string | null = sessionIdFromEnv(),
  configDir: string = CONFIG_DIR,
): Promise<ChildResult> {
  const { problem } = launch.agent === "claude" && launch.resumeId ? placeTranscriptOrProblem({ sessionId: launch.resumeId, cwd: opts.cwd }) : {};
  if (problem) {
    process.stderr.write(`cast exec: ${problem}\n`);
    return Promise.resolve({ code: 1, output: problem });
  }
  if (!callerSessionId) return start(launch.binary, launch.binaryArgs, opts);
  if (launch.childSessionId) {
    declareSpawnParent(configDir, launch.childSessionId, callerSessionId);
    return start(launch.binary, launch.binaryArgs, opts);
  }
  if (!announcesSessionId(launch.agent)) return start(launch.binary, launch.binaryArgs, opts);
  let head = "";
  let declared = false;
  const watchOutput = (text: string) => {
    if (declared) return;
    head = (head + text).slice(-4096);
    const id = announcedSessionId(launch.agent, head);
    if (!id) return;
    declared = true;
    declareSpawnParent(configDir, id, callerSessionId);
  };
  return start(launch.binary, launch.binaryArgs, { ...opts, watchOutput });
}

// ─── Definitions and chains from the workspace ──────────────────────────────

async function loadDefinition(deps: GroupDeps, name: string): Promise<AgentDefinitionSpec> {
  const def = await apiPost(deps, "/cli/agents/resolve", { name }, { read: true });
  if (!def) {
    console.error(`No agent definition named "${name}". See: cast agent ls`);
    process.exit(1);
  }
  return def as AgentDefinitionSpec;
}

async function loadChain(deps: GroupDeps, name: string): Promise<{ chain: AgentChainSpec; definitions: Record<string, AgentDefinitionSpec> }> {
  const res = await apiPost(deps, "/cli/chains/resolve", { name }, { read: true });
  if (!res?.chain) {
    console.error(`No chain named "${name}". See: cast agent chains`);
    process.exit(1);
  }
  if (res.missing?.length) {
    console.error(`Chain "${name}" names definitions that do not exist: ${res.missing.join(", ")}`);
    process.exit(1);
  }
  return res;
}

// ─── Command ────────────────────────────────────────────────────────────────

function tail(text: string, lines: number): string {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

export interface ChainRunOptions {
  flags: ExecFlags;
  dir: string;
  timeoutMs?: number;
  quiet?: boolean;
  dryRun?: boolean;
  /** the-line.md L7: the run is bound to this task or plan. */
  taskId?: string;
  planId?: string;
  /** Test seam: how each step's command is started (default: spawn it). */
  launch?: ChildLauncher;
}

/** Run a chain: each step's captured output feeds the next step's template.
 *  Progress goes to stderr, the last step's output (or the JSON envelope when
 *  the output format is json) to stdout. Returns the exit code. Shared by
 *  `cast exec --chain` and `cast agent run`.
 *
 *  the-line.md L7: the chain is also a run. The compiled graph is upserted,
 *  a run is created (bound with --task or --plan, spawner = this session),
 *  each step reports running and then completed or failed with its output
 *  head, and the run ends completed or failed. Recording never stops the
 *  chain: an unreachable backend prints one note and the steps still run. */
export async function runChain(deps: GroupDeps, chainName: string, task: string, opts: ChainRunOptions): Promise<number> {
  const { chain, definitions } = await loadChain(deps, chainName);
  if (!task) {
    console.error(`Give the chain a task: cast exec --chain ${chain.name} "…"`);
    return 1;
  }
  const say = (line: string) => { if (!opts.quiet) process.stderr.write(line + "\n"); };
  const json = opts.flags.outputFormat === "json";
  const startChild = opts.launch ?? runChild;
  const steps: Array<{ agent: string; prompt: string; code: number; output: string; ms: number }> = [];
  // The graph is compiled before any step runs so a resolve error and a dry
  // run never leave a half recorded run behind.
  const graph = compileChainWorkflow(chain, definitions);
  let run: RecordedRun | undefined;
  let previous: string | undefined;
  for (let i = 0; i < chain.steps.length; i++) {
    const step = chain.steps[i];
    const def = definitions[step.agent];
    const nodeId = `step-${i + 1}`;
    const prompt = renderChainStepPrompt(step.prompt, { task, previous });
    let launch: ResolvedLaunch;
    try {
      // The child always answers in text: `{previous}` is prose for the next
      // step, and the output format flag shapes only this command's envelope.
      launch = resolveLaunch(prompt, { ...opts.flags, outputFormat: undefined }, def, "claude");
    } catch (err) {
      console.error((err as Error).message);
      await run?.finish(nodeId, "failed", (err as Error).message);
      return 1;
    }
    for (const w of launch.warnings) process.stderr.write(`cast exec: ${w}\n`);
    if (opts.dryRun) {
      console.log(`# step ${i + 1}/${chain.steps.length} ${step.agent}\n${formatPrintCommand(launch.binary, launch.binaryArgs)}`);
      continue;
    }
    if (!opts.launch && !path.isAbsolute(launch.agentBinary) && !whichBin(launch.agentBinary)) {
      console.error(`${launch.agentBinary} not found on PATH. Install the ${AGENT_CLIENTS[launch.agent].displayName} CLI.`);
      await run?.finish(nodeId, "failed", `${launch.agentBinary} not found on PATH`);
      return 1;
    }
    run ??= await startRecordedRun(deps, graph, { taskId: opts.taskId, planId: opts.planId, projectPath: opts.dir, note: say });
    say(`▸ step ${i + 1}/${chain.steps.length} ${step.agent} (${launch.agent})`);
    await run.node(nodeId, "running");
    const started = Date.now();
    const result = await startLaunch(launch, { cwd: opts.dir, timeoutMs: opts.timeoutMs, inheritStdin: false, capture: true }, startChild);
    const ms = Date.now() - started;
    steps.push({ agent: step.agent, prompt, code: result.code, output: result.output, ms });
    if (result.code !== 0) {
      say(`✗ ${step.agent} failed (exit ${result.code}) after ${Math.round(ms / 1000)}s`);
      if (!opts.quiet && result.output.trim()) process.stderr.write(tail(result.output, 12) + "\n");
      const reason = `${step.agent} exited ${result.code}`;
      await run.node(nodeId, "failed", { outcome: "failure", result_preview: resultPreview(result.output), fail_reason: reason });
      await run.finish(nodeId, "failed", reason);
      if (json) console.log(JSON.stringify({ chain: chain.name, task, steps, ok: false }, null, 2));
      else process.stdout.write(result.output);
      return result.code;
    }
    say(`✓ ${step.agent} done in ${Math.round(ms / 1000)}s (${result.output.length} chars)`);
    await run.node(nodeId, "completed", { outcome: "success", result_preview: resultPreview(result.output) });
    previous = result.output.trim();
  }
  if (opts.dryRun) return 0;
  await run?.finish("exit", "completed");
  if (json) console.log(JSON.stringify({ chain: chain.name, task, steps, ok: true }, null, 2));
  else process.stdout.write((previous ?? "") + "\n");
  return 0;
}

export function registerExecCommand(program: Command, deps: GroupDeps): void {
  program
    .command("exec")
    .description(commandGroup("exec").description)
    .argument("[prompt...]", "Prompt; omit or pass '-' to read stdin")
    .option("--agent <type>", `Agent: ${AGENT_NAMES} (default: claude, or the definition's)`)
    .option("-m, --model <model>", "Model (picker key or raw id, e.g. opus, grok-4.6)")
    .option("--effort <level>", "Reasoning effort (claude: low|medium|high|xhigh|max; varies by agent)")
    .option("--as <definition>", "Run as a named agent definition (cast agent ls); explicit flags override it")
    .option("--chain <name>", "Run a chain: the prompt is the task, each step's output feeds the next")
    .option("-j, --jobs <n>", "Parallel: each prompt is its own run, at most n at once")
    .option("--task <id>", "Record the chain or parallel run against this task (ct-N)")
    .option("--plan <id>", "Record the chain or parallel run against this plan (pl-N)")
    .option("-C, --dir <path>", "Working directory (default: current directory)")
    .option("--output-format <fmt>", "text (default), json, or stream-json")
    .option("--permission-mode <mode>", "bypass (default), default, acceptEdits, full_auto, or a native mode")
    .option("-r, --resume <id>", "Resume a previous session by id")
    .option("-c, --continue", "Continue the most recent session in this directory")
    .option("--max-turns <n>", "Cap agentic turns (claude, grok)")
    .option("--system-prompt <text>", "Replace the default system prompt (claude, grok, pi)")
    .option("--append-system-prompt <text>", "Append to the default system prompt (claude, grok, pi)")
    .option("--json-schema <schema>", "Constrain the final answer to a JSON schema (claude, grok)")
    .option("--bare", "Minimal start: skip hooks/plugins/CLAUDE.md discovery (claude; opencode --pure)")
    .option("--isolated", "Start in a git worktree (grok, cursor, gemini native --worktree)")
    .option("--timeout <duration>", "Kill the run after this long (30s, 2m, 10m)")
    .option("--quiet", "Parallel and chain runs: no progress on stderr")
    .option("--answer-only", "Answer from the prompt alone: claude with no tools or MCP servers, ignoring configured agent args and permission settings")
    .option("--dry-run", "Print the resolved command and exit without running it")
    .action(async (rawParts: string[], options: Record<string, unknown>) => {
      let explicitAgent: AgentClientId | undefined;
      if (options.agent) {
        try {
          explicitAgent = parseExecutionAgentClientId(String(options.agent));
        } catch {
          console.error(`Unknown agent "${options.agent}". Use: ${AGENT_NAMES}`);
          process.exit(1);
        }
      }

      const outputFormat = parseOutputFormat(options.outputFormat as string | undefined);
      if (options.outputFormat && !outputFormat) {
        console.error(`Unknown --output-format "${options.outputFormat}". Use: text, json, stream-json`);
        process.exit(1);
      }
      const timeoutMs = options.timeout ? parseExecTimeout(String(options.timeout)) : undefined;
      if (options.timeout && timeoutMs == null) {
        console.error(`Unknown --timeout "${options.timeout}". Use 30s, 2m, 10m, or a number of seconds.`);
        process.exit(1);
      }
      const maxTurns = options.maxTurns != null ? parseInt(String(options.maxTurns), 10) : undefined;
      if (options.maxTurns != null && (!Number.isFinite(maxTurns) || (maxTurns as number) < 1)) {
        console.error(`--max-turns must be a positive integer (got "${options.maxTurns}")`);
        process.exit(1);
      }
      const jobs = options.jobs != null ? parseInt(String(options.jobs), 10) : undefined;
      if (options.jobs != null && (!Number.isFinite(jobs) || (jobs as number) < 1)) {
        console.error(`--jobs must be a positive integer (got "${options.jobs}")`);
        process.exit(1);
      }
      if (jobs && options.chain) {
        console.error("--jobs and --chain do not combine: a chain is sequential by definition.");
        process.exit(1);
      }

      const dir = options.dir
        ? path.resolve(String(options.dir).replace(/^~/, os.homedir()))
        : (process.env.CODECAST_CWD || process.cwd());
      if (!fs.existsSync(dir)) {
        console.error(`Directory not found: ${dir}`);
        process.exit(1);
      }

      const flags: ExecFlags = {
        agent: explicitAgent,
        model: options.model ? String(options.model) : undefined,
        effort: options.effort ? String(options.effort) : undefined,
        outputFormat,
        permissionMode: options.permissionMode ? String(options.permissionMode) : undefined,
        resumeId: options.resume ? String(options.resume) : undefined,
        continueLast: !!options.continue,
        maxTurns,
        systemPrompt: options.systemPrompt ? String(options.systemPrompt) : undefined,
        appendSystemPrompt: options.appendSystemPrompt ? String(options.appendSystemPrompt) : undefined,
        jsonSchema: options.jsonSchema ? String(options.jsonSchema) : undefined,
        bare: !!options.bare,
        isolated: !!options.isolated,
        answerOnly: !!options.answerOnly,
      };
      const quiet = !!options.quiet;
      const say = (line: string) => { if (!quiet) process.stderr.write(line + "\n"); };
      const stdinDeps = { stdinIsTTY: !!process.stdin.isTTY, readStdin: readStdinBody };

      const definition = options.as ? await loadDefinition(deps, String(options.as)) : undefined;

      const launchOrExit = (prompt: string, def: AgentDefinitionSpec | undefined, override: Partial<ExecFlags> = {}): ResolvedLaunch => {
        try {
          const launch = resolveLaunch(prompt, { ...flags, ...override }, def, "claude");
          for (const w of launch.warnings) process.stderr.write(`cast exec: ${w}\n`);
          if (!path.isAbsolute(launch.agentBinary) && !whichBin(launch.agentBinary)) {
            console.error(`${launch.agentBinary} not found on PATH. Install the ${AGENT_CLIENTS[launch.agent].displayName} CLI, or pick another --agent.`);
            process.exit(1);
          }
          return launch;
        } catch (err) {
          console.error((err as Error).message);
          process.exit(1);
        }
      };

      // ── Chain ──────────────────────────────────────────────────────────
      if (options.chain) {
        let task: string;
        try {
          task = resolveExecPrompt(rawParts ?? [], stdinDeps).prompt;
        } catch (err) {
          console.error((err as Error).message);
          process.exit(1);
        }
        const code = await runChain(deps, String(options.chain), task, {
          flags, dir, timeoutMs, quiet, dryRun: !!options.dryRun,
          taskId: options.task ? String(options.task) : undefined,
          planId: options.plan ? String(options.plan) : undefined,
        });
        process.exit(code);
      }

      // ── Parallel ───────────────────────────────────────────────────────
      if (jobs) {
        let prompts: string[];
        try {
          prompts = resolveExecPrompts(rawParts ?? [], stdinDeps);
        } catch (err) {
          console.error((err as Error).message);
          process.exit(1);
        }
        if (prompts.length === 0) {
          console.error('Give one or more prompts: cast exec -j 4 "a" "b"   or   cast exec -j 4 - - <<\'EOF\' … --- … EOF');
          process.exit(1);
        }
        if (options.dryRun) {
          prompts.forEach((p, i) => {
            const launch = launchOrExit(p, definition);
            console.log(`# task ${i + 1}/${prompts.length}\n${formatPrintCommand(launch.binary, launch.binaryArgs)}`);
          });
          return;
        }
        // the-line.md L7: one run for the whole fan out, one node per input.
        // A parallel run needs no sign in; without one only the record is skipped.
        const run = readAuthConfig(CONFIG_DIR)?.auth_token
          ? await startRecordedRun(deps, compileParallelWorkflow(prompts, definition), {
              taskId: options.task ? String(options.task) : undefined,
              planId: options.plan ? String(options.plan) : undefined,
              projectPath: dir,
              note: say,
            })
          : unrecordedRun("not signed in; run cast auth", say);
        await run.node("fanout", "completed", { outcome: "success" });
        const sem = countingSemaphore(jobs);
        const results = await Promise.all(
          prompts.map((prompt, i) =>
            sem.run(async () => {
              const nodeId = `input-${i + 1}`;
              const launch = launchOrExit(prompt, definition, { outputFormat: undefined });
              say(`▸ task ${i + 1}/${prompts.length} started (${launch.agent})`);
              await run.node(nodeId, "running");
              const started = Date.now();
              const result = await startLaunch(launch, { cwd: dir, timeoutMs, inheritStdin: false, capture: true });
              const ms = Date.now() - started;
              say(`${result.code === 0 ? "✓" : "✗"} task ${i + 1}/${prompts.length} ${result.code === 0 ? "done" : `failed (exit ${result.code})`} in ${Math.round(ms / 1000)}s`);
              await run.node(nodeId, result.code === 0 ? "completed" : "failed", {
                outcome: result.code === 0 ? "success" : "failure",
                result_preview: resultPreview(result.output),
              });
              return { index: i, prompt, code: result.code, output: result.output, ms };
            }),
          ),
        );
        const allOk = results.every((r) => r.code === 0);
        const failedCount = results.filter((r) => r.code !== 0).length;
        await run.node("fanin", allOk ? "completed" : "failed", { outcome: allOk ? "success" : "failure" });
        await run.finish(allOk ? "exit" : "fanin", allOk ? "completed" : "failed", allOk ? undefined : `${failedCount} of ${results.length} inputs failed`);
        if (outputFormat === "json") {
          console.log(JSON.stringify({ tasks: results, ok: results.every((r) => r.code === 0) }, null, 2));
        } else {
          for (const r of results) {
            console.log(`### task ${r.index + 1}: ${r.prompt.split("\n")[0].slice(0, 80)}${r.code === 0 ? "" : ` (exit ${r.code})`}\n`);
            console.log(r.output.trimEnd() + "\n");
          }
        }
        process.exit(results.every((r) => r.code === 0) ? 0 : 1);
      }

      // ── Single ─────────────────────────────────────────────────────────
      let prompt: string;
      let inheritStdin: boolean;
      try {
        const resolved = resolveExecPrompt(rawParts ?? [], stdinDeps);
        prompt = resolved.prompt;
        inheritStdin = resolved.inheritStdin;
      } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
      }
      if (!prompt) {
        console.error('Give a prompt: cast exec "…"   or   cast exec - <<\'EOF\' … EOF');
        process.exit(1);
      }
      const launch = launchOrExit(prompt, definition);
      if (options.dryRun) {
        console.log(formatPrintCommand(launch.binary, launch.binaryArgs));
        return;
      }
      try {
        const result = await startLaunch(launch, { cwd: dir, timeoutMs, inheritStdin });
        process.exit(result.code);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`cast exec failed: ${msg}`);
        process.exit(1);
      }
    });
}
