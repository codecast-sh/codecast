import { startLogOver } from "../workspace/recordHold.js";
import { spawn, spawnSync, whichBin, type ChildProcess } from "../proc.js";
import { existsSync, writeFileSync, unlinkSync, readFileSync, readdirSync, statSync, mkdirSync, copyFileSync, renameSync, rmSync } from "fs";
import { dirname, join } from "path";
import { TEMP_FILE_MODE, agentTempDir, sweptTempDir, writeAgentTempFile } from "../tempFiles.js";
import { tmuxRun } from "../tmux.js";
import { withTmuxSession } from "../tmuxRoute.js";
import { appendModelEffortFlags, formatPrintCommand } from "../launchCommand.js";
import { inlineClaudeArgs } from "../noMemoryLaunch.js";
import { NO_MEMORY_ENV, noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import { argvOnLaunchAccount } from "../ccAccounts.js";

export interface AgentHandle {
  id: string;
  taskShortId: string;
  runtime: string;
  spawnedAt: number;
  pid?: number;
}

export interface AgentOutput {
  text: string;
  markers: {
    status: "blocked" | "needs_context" | "done_with_concerns" | null;
    detail: string;
  };
}

export interface SpawnOpts {
  sessionName: string;
  prompt: string;
  model: string;
  /** Reasoning effort (task-graph.md TG8); a level the client lacks is dropped. */
  effort?: string;
  workingDir: string;
  resourceIndex?: number;
  taskShortId?: string;
}

/** The client's effort flag for `effort`, as every other launch path writes it. */
function effortArgs(agentType: "claude" | "codex", effort: string | undefined): string[] {
  const args: string[] = [];
  appendModelEffortFlags(args, { agentType, requestedEffort: effort });
  return args;
}

/** `claude` with these arguments on the account this machine's sessions run on, as every other launch path starts it. */
function claudeArgv(args: string[]): [string, string[]] {
  const [cmd, ...rest] = argvOnLaunchAccount(["claude", ...args], (msg) => console.error(msg));
  return [cmd, rest];
}

export interface AgentRuntime {
  name: string;
  available(): boolean;
  spawn(opts: SpawnOpts): AgentHandle;
  isAlive(handle: AgentHandle): boolean;
  getOutput(handle: AgentHandle, lines?: number): AgentOutput;
  kill(handle: AgentHandle): void;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FileStats {
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  modifiedAt: number;
  createdAt: number;
}

export interface DirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
}

export interface Sandbox {
  name: string;
  workingDir: string;

  // Core execution
  execCommand(command: string, opts?: { cwd?: string; timeout?: number; env?: Record<string, string> }): ExecResult;
  spawnAgent(opts: SpawnOpts): AgentHandle;

  // File operations
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  deleteFile(path: string): void;
  moveFile(src: string, dst: string): void;
  copyFile(src: string, dst: string): void;
  fileExists(path: string): boolean;
  fileStats(path: string): FileStats | null;

  // Directory operations
  listDirectory(path: string): DirEntry[];
  createDirectory(path: string, recursive?: boolean): void;
  deleteDirectory(path: string, recursive?: boolean): void;

  // Search operations
  grep(pattern: string, path: string, opts?: { glob?: string; maxResults?: number }): string[];
  glob(pattern: string, opts?: { cwd?: string }): string[];

  // Git operations
  gitExec(args: string[], opts?: { cwd?: string }): ExecResult;
  gitDiff(base?: string): string;
  gitCommit(message: string, trailers?: Record<string, string>): ExecResult;

  // Environment
  getWorkingDir(): string;
  setWorkingDir(path: string): void;
  getEnv(key: string): string | undefined;
}

export class LocalSandbox implements Sandbox {
  name = "local";
  workingDir: string;
  private runtime: AgentRuntime;

  constructor(runtime?: AgentRuntime, workingDir?: string) {
    this.runtime = runtime || detectRuntime();
    this.workingDir = workingDir || process.cwd();
  }

  execCommand(command: string, opts?: { cwd?: string; timeout?: number; env?: Record<string, string> }): ExecResult {
    const result = spawnSync("sh", ["-c", command], {
      encoding: "utf-8",
      cwd: opts?.cwd || this.workingDir,
      timeout: opts?.timeout || 60_000,
      stdio: ["pipe", "pipe", "pipe"],
      env: opts?.env ? { ...process.env, ...opts.env } : undefined,
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout || "",
      stderr: result.stderr || "",
    };
  }

  readFile(path: string): string {
    return readFileSync(path, "utf-8");
  }

  writeFile(path: string, content: string): void {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, content, "utf-8");
  }

  deleteFile(path: string): void {
    if (existsSync(path)) rmSync(path);
  }

  moveFile(src: string, dst: string): void {
    const dir = dirname(dst);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    renameSync(src, dst);
  }

  copyFile(src: string, dst: string): void {
    const dir = dirname(dst);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    copyFileSync(src, dst);
  }

  fileExists(path: string): boolean {
    return existsSync(path);
  }

  fileStats(path: string): FileStats | null {
    if (!existsSync(path)) return null;
    const s = statSync(path);
    return {
      size: s.size,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
      modifiedAt: s.mtimeMs,
      createdAt: s.birthtimeMs,
    };
  }

  listDirectory(path: string): DirEntry[] {
    if (!existsSync(path)) return [];
    return readdirSync(path, { withFileTypes: true }).map(d => ({
      name: d.name,
      isFile: d.isFile(),
      isDirectory: d.isDirectory(),
    }));
  }

  createDirectory(path: string, recursive = true): void {
    mkdirSync(path, { recursive });
  }

  deleteDirectory(path: string, recursive = false): void {
    rmSync(path, { recursive, force: recursive });
  }

  grep(pattern: string, path: string, opts?: { glob?: string; maxResults?: number }): string[] {
    const args = ["-r", "-l", "--color=never"];
    if (opts?.glob) args.push("--include", opts.glob);
    args.push(pattern, path);
    const result = spawnSync("grep", args, {
      encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000,
    });
    if (result.status !== 0 && result.status !== 1) return [];
    const lines = (result.stdout || "").trim().split("\n").filter(Boolean);
    return opts?.maxResults ? lines.slice(0, opts.maxResults) : lines;
  }

  glob(pattern: string, opts?: { cwd?: string }): string[] {
    const cwd = opts?.cwd || this.workingDir;
    const result = spawnSync("find", [cwd, "-path", `*${pattern}*`, "-type", "f"], {
      encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000,
    });
    if (result.status !== 0) return [];
    return (result.stdout || "").trim().split("\n").filter(Boolean);
  }

  gitExec(args: string[], opts?: { cwd?: string }): ExecResult {
    const result = spawnSync("git", args, {
      encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"],
      cwd: opts?.cwd || this.workingDir,
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout || "",
      stderr: result.stderr || "",
    };
  }

  gitDiff(base = "HEAD"): string {
    return this.gitExec(["diff", base]).stdout;
  }

  gitCommit(message: string, trailers?: Record<string, string>): ExecResult {
    let fullMessage = message;
    if (trailers && Object.keys(trailers).length > 0) {
      fullMessage += "\n\n" + Object.entries(trailers).map(([k, v]) => `${k}: ${v}`).join("\n");
    }
    this.gitExec(["add", "-A"]);
    return this.gitExec(["commit", "-m", fullMessage]);
  }

  getWorkingDir(): string {
    return this.workingDir;
  }

  setWorkingDir(path: string): void {
    this.workingDir = path;
  }

  getEnv(key: string): string | undefined {
    return process.env[key];
  }

  spawnAgent(opts: SpawnOpts): AgentHandle {
    return this.runtime.spawn(opts);
  }
}

const childProcesses = new Map<string, ChildProcess>();

function logPath(sessionName: string, dir = agentTempDir("agents")): string {
  return join(dir, `codecast-agent-${sessionName}.log`);
}

function whichSync(cmd: string): boolean {
  return whichBin(cmd) !== null;
}

function readLogTail(path: string, lines: number): string {
  if (!existsSync(path)) return "";
  const r = spawnSync("tail", ["-n", String(lines), path], { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
  return r.status === 0 ? (r.stdout || "") : "";
}

export function parseAgentMarkers(output: string): AgentOutput["markers"] {
  const lines = output.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    const blockedMatch = line.match(/^(?:\*\*)?(?:Status:\s*)?BLOCKED(?:\*\*)?[:\s]+(.+)/i);
    if (blockedMatch) return { status: "blocked", detail: blockedMatch[1].trim() };
    const needsMatch = line.match(/^(?:\*\*)?(?:Status:\s*)?NEEDS_CONTEXT(?:\*\*)?[:\s]+(.+)/i);
    if (needsMatch) return { status: "needs_context", detail: needsMatch[1].trim() };
    const concernsMatch = line.match(/^(?:\*\*)?(?:Status:\s*)?DONE_WITH_CONCERNS(?:\*\*)?[:\s]+(.+)/i);
    if (concernsMatch) return { status: "done_with_concerns", detail: concernsMatch[1].trim() };
  }
  return { status: null, detail: "" };
}

export class ClaudeCodeRuntime implements AgentRuntime {
  name = "claude-code";

  available(): boolean {
    return whichSync("claude");
  }

  spawn(opts: SpawnOpts): AgentHandle {
    const log = logPath(opts.sessionName, sweptTempDir("agents"));
    const logFd = startLogOver(log, TEMP_FILE_MODE);

    const child = spawn(...claudeArgv(inlineClaudeArgs([
      "-p", opts.prompt,
      "--model", opts.model,
      ...effortArgs("claude", opts.effort),
      "--permission-mode", "bypassPermissions",
    ])), {
      cwd: opts.workingDir,
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    child.unref();

    const handle: AgentHandle = {
      id: opts.sessionName,
      taskShortId: opts.taskShortId || "",
      runtime: this.name,
      spawnedAt: Date.now(),
      pid: child.pid,
    };

    childProcesses.set(opts.sessionName, child);
    return handle;
  }

  isAlive(handle: AgentHandle): boolean {
    const child = childProcesses.get(handle.id);
    if (child) return child.exitCode === null;
    if (!handle.pid) return false;
    const r = spawnSync("kill", ["-0", String(handle.pid)], { stdio: ["pipe", "pipe", "pipe"] });
    return r.status === 0;
  }

  getOutput(handle: AgentHandle, lines = 500): AgentOutput {
    const text = readLogTail(logPath(handle.id), lines);
    return { text, markers: parseAgentMarkers(text) };
  }

  kill(handle: AgentHandle): void {
    const child = childProcesses.get(handle.id);
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      childProcesses.delete(handle.id);
      return;
    }
    if (handle.pid) {
      spawnSync("kill", [String(handle.pid)], { stdio: ["pipe", "pipe", "pipe"] });
    }
    childProcesses.delete(handle.id);
  }
}

/** The arguments of a Codex run. A workflow runner started from a session without memory has the flag in its env (daemon.ts launchWorkflowRun), and Codex takes its switches as options, not as env. */
export function codexExecArgs(opts: SpawnOpts, caller: NodeJS.ProcessEnv = process.env): string[] {
  return ["exec", opts.prompt, "-m", opts.model, ...effortArgs("codex", opts.effort), ...(caller[NO_MEMORY_ENV] === "1" ? noMemorySwitches("codex").args : [])];
}

export class CodexRuntime implements AgentRuntime {
  name = "codex";

  available(): boolean {
    return whichSync("codex");
  }

  spawn(opts: SpawnOpts): AgentHandle {
    const log = logPath(opts.sessionName, sweptTempDir("agents"));
    const logFd = startLogOver(log, TEMP_FILE_MODE);

    const child = spawn("codex", codexExecArgs(opts), {
      cwd: opts.workingDir,
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    child.unref();

    const handle: AgentHandle = {
      id: opts.sessionName,
      taskShortId: opts.taskShortId || "",
      runtime: this.name,
      spawnedAt: Date.now(),
      pid: child.pid,
    };

    childProcesses.set(opts.sessionName, child);
    return handle;
  }

  isAlive(handle: AgentHandle): boolean {
    const child = childProcesses.get(handle.id);
    if (child) return child.exitCode === null;
    if (!handle.pid) return false;
    const r = spawnSync("kill", ["-0", String(handle.pid)], { stdio: ["pipe", "pipe", "pipe"] });
    return r.status === 0;
  }

  getOutput(handle: AgentHandle, lines = 500): AgentOutput {
    const text = readLogTail(logPath(handle.id), lines);
    return { text, markers: parseAgentMarkers(text) };
  }

  kill(handle: AgentHandle): void {
    const child = childProcesses.get(handle.id);
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      childProcesses.delete(handle.id);
      return;
    }
    if (handle.pid) {
      spawnSync("kill", [String(handle.pid)], { stdio: ["pipe", "pipe", "pipe"] });
    }
    childProcesses.delete(handle.id);
  }
}

/** A tmux pane starts from the tmux server's environment, not the runner's: a runner without memory hands its switches to the agent in the command. */
export function tmuxPaneCommand(command: string, caller: NodeJS.ProcessEnv = process.env): string {
  if (caller[NO_MEMORY_ENV] !== "1") return command;
  return `env ${Object.entries(noMemorySwitches("claude").env).map(([k, v]) => `${k}=${v}`).join(" ")} ${command}`;
}

/** What an agent's pane runs. It goes through sh, and a task's model is anyone's to write: every argument is quoted. */
export function paneCommand(opts: Pick<SpawnOpts, "model" | "effort">): string {
  return formatPrintCommand(...claudeArgv(inlineClaudeArgs(["--model", opts.model, ...effortArgs("claude", opts.effort), "--dangerously-skip-permissions"])));
}

export class TmuxRuntime implements AgentRuntime {
  name = "tmux";

  available(): boolean {
    return whichSync("tmux");
  }

  spawn(opts: SpawnOpts): AgentHandle {
    const promptFile = writeAgentTempFile("agents", `agent-prompt-${opts.sessionName}.md`, opts.prompt);

    tmuxRun(["new-session", "-d", "-s", opts.sessionName, "-c", opts.workingDir, tmuxPaneCommand(paneCommand(opts))]);

    this.waitForReady(opts.sessionName);

    const bufName = `agent-spawn-${opts.sessionName}`;
    // load-buffer names no target; the scope puts the buffer on the server the paste reads.
    withTmuxSession(opts.sessionName, () => {
      tmuxRun(["load-buffer", "-b", bufName, promptFile]);
      tmuxRun(["paste-buffer", "-t", opts.sessionName, "-b", bufName, "-d"]);
    });

    spawnSync("sleep", ["1"]);
    tmuxRun(["send-keys", "-t", opts.sessionName, "Enter"]);
    spawnSync("sleep", ["0.2"]);
    tmuxRun(["send-keys", "-t", opts.sessionName, "Enter"]);
    try { unlinkSync(promptFile); } catch {}

    return {
      id: opts.sessionName,
      taskShortId: opts.taskShortId || "",
      runtime: this.name,
      spawnedAt: Date.now(),
    };
  }

  private waitForReady(sessionName: string, maxWaitMs = 30000): void {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      const pane = tmuxRun(["capture-pane", "-p", "-J", "-t", `${sessionName}:0.0`, "-S", "-50"]);
      if (pane.status === 0 && pane.stdout.includes("❯")) return;
      spawnSync("sleep", ["0.5"]);
    }
  }

  isAlive(handle: AgentHandle): boolean {
    return tmuxRun(["has-session", "-t", handle.id]).status === 0;
  }

  getOutput(handle: AgentHandle, lines = 500): AgentOutput {
    const r = tmuxRun(["capture-pane", "-p", "-J", "-t", `${handle.id}:0.0`, "-S", `-${lines}`]);
    const text = r.status === 0 ? r.stdout : "";
    return { text, markers: parseAgentMarkers(text) };
  }

  kill(handle: AgentHandle): void {
    tmuxRun(["kill-session", "-t", handle.id]);
  }
}

export function detectRuntime(): AgentRuntime {
  if (whichSync("claude")) return new ClaudeCodeRuntime();
  if (whichSync("codex")) return new CodexRuntime();
  if (whichSync("tmux")) return new TmuxRuntime();
  throw new Error("No agent runtime available. Install claude, codex, or tmux.");
}
