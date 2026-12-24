// What reaches an agent of a session without memory beyond its switches: the line that says so,
// for a launch no SessionStart hook prints it to (stable mode off), and the workflow runner's env.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { NO_MEMORY_ENV, NO_MEMORY_LINE, noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import { STABLE_ENV_MODE } from "@codecast/shared/contracts";
import {
  execWithoutMemory, gateNoMemory, inlineClaudeArgs, NO_MEMORY_UNKNOWN_WORKFLOW_TEXT, runnerMemoryEnv, triggerRunMemory, withLine, type NoMemoryServer,
} from "./noMemoryLaunch.js";
import { codexExecArgs, tmuxPaneCommand } from "./agents/runtime.js";
import { beforePrompt } from "./launchCommand.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

let dir = "";
let savedDir: string | undefined;
let n = 0;
const id = () => `line-conv${++n}`;
const log = () => {};
const row = (no_memory: boolean): NoMemoryServer => ({ getProjectInfo: async () => ({ no_memory }) });
const down: NoMemoryServer = { getProjectInfo: async () => { throw new Error("server unreachable"); } };

beforeEach(() => {
  savedDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-memory-line-"));
  pointCodecastDir(dir);
});
afterEach(() => {
  if (savedDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = savedDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the line, with stable mode off (no hook prints it)", () => {
  test("a Claude launch gets it as an appended system prompt read from a 0600 file", async () => {
    const c = id();
    const gate = await gateNoMemory(row(true), c, "claude", log, { hookless: true });
    expect(gate.line).toBe(NO_MEMORY_LINE);
    const file = /cat (\S+)\)?"?$/.exec(gate.lineWords)?.[1]?.replace(/["')]/g, "") ?? "";
    expect(gate.lineWords).toContain("--append-system-prompt");
    expect(fs.readFileSync(file, "utf-8")).toBe(NO_MEMORY_LINE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test("with stable mode on the hook prints it, so the launch itself carries none", async () => {
    const gate = await gateNoMemory(row(true), id(), "claude", log, { hookless: false });
    expect(gate.line).toBeUndefined();
    expect(gate.lineWords).toBe("");
    expect(gate.env[NO_MEMORY_ENV]).toBe("1");
  });

  test("a session with memory gets nothing, either way", async () => {
    for (const hookless of [true, false]) {
      const gate = await gateNoMemory(row(false), id(), "claude", log, { hookless });
      expect(gate.line).toBeUndefined();
      expect(gate.lineWords).toBe("");
    }
  });

  test("Codex and Grok get theirs from the stable block they already take (daemon buildCodexStableContext), not from the command line", async () => {
    for (const agent of ["codex", "grok"] as const) {
      const gate = await gateNoMemory(row(true), id(), agent, log, { hookless: true });
      expect(gate.line).toBeUndefined();
      expect(gate.lineWords).toBe("");
    }
  });

  test("withLine adds it to the last appended prompt, or as one", () => {
    expect(withLine(["claude", "--print"], "L")).toEqual(["claude", "--print", "--append-system-prompt", "L"]);
    expect(withLine(["claude", "--append-system-prompt", "A", "-x"], "L")).toEqual(["claude", "--append-system-prompt", "A\n\nL", "-x"]);
    expect(withLine(["claude", "--append-system-prompt"], "L")).toEqual(["claude", "--append-system-prompt", "--append-system-prompt", "L"]);
  });

  test("a trigger run and cast exec take it for a Claude child, never for Codex", async () => {
    const c = id();
    expect((await triggerRunMemory(row(true), c, "claude", log, true)).line).toBe(NO_MEMORY_LINE);
    expect((await triggerRunMemory(row(true), id(), "claude", log, false)).line).toBeUndefined();
    const launch = { agent: "claude" as const, binary: "claude", binaryArgs: ["--print"] };
    const caller = { [NO_MEMORY_ENV]: "1" };
    expect(execWithoutMemory(launch, caller, true).binaryArgs.slice(-2)).toEqual(["--append-system-prompt", NO_MEMORY_LINE]);
    expect(execWithoutMemory(launch, caller, false).binaryArgs).not.toContain("--append-system-prompt");
    expect(execWithoutMemory({ agent: "codex", binary: "codex", binaryArgs: ["exec"] }, caller, true).binaryArgs.join(" ")).not.toContain(NO_MEMORY_LINE);
  });
});

describe("a workflow runner started from a session without memory", () => {
  test("gets every agent's switches and the flag; a run with memory gets none", async () => {
    const c = id();
    const { env, refused } = await runnerMemoryEnv(row(true), { primary_conversation_id: c }, log);
    expect(refused).toBeUndefined();
    expect(env).toMatchObject({ [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", GROK_MEMORY: "0" });
    expect(await runnerMemoryEnv(row(false), { primary_conversation_id: id() }, log)).toEqual({ env: {} });
    expect(await runnerMemoryEnv(down, {}, log)).toEqual({ env: {} });
  });

  test("does not start when the flag cannot be told, and starts again from the saved answer", async () => {
    const c = id();
    const refused = await runnerMemoryEnv(down, { primary_conversation_id: c }, log);
    expect(refused).toEqual({ env: {}, refused: NO_MEMORY_UNKNOWN_WORKFLOW_TEXT });
    // The run itself could not be read: nothing says which session to ask about.
    expect((await runnerMemoryEnv(row(false), null, log)).refused).toBe(NO_MEMORY_UNKNOWN_WORKFLOW_TEXT);
    const d = id();
    await runnerMemoryEnv(row(true), { primary_conversation_id: d }, log);
    expect((await runnerMemoryEnv(down, { primary_conversation_id: d }, log)).env[NO_MEMORY_ENV]).toBe("1");
  });

  test("its inline Claude child gets the line only when no hook prints it", () => {
    const args = ["claude", "--print", "@p.md"];
    expect(inlineClaudeArgs(args, {}, dir)).toEqual(args);
    expect(inlineClaudeArgs(args, { [NO_MEMORY_ENV]: "1" }, dir)).toEqual([...args, "--append-system-prompt", NO_MEMORY_LINE]);
    expect(inlineClaudeArgs(args, { [NO_MEMORY_ENV]: "1", [STABLE_ENV_MODE]: "solo" }, dir)).toEqual(args);
  });

  test("a Codex switch goes in front of the prompt words that codex_args can end in", () => {
    const switches = noMemorySwitches("codex").args;
    expect(beforePrompt(["--search", "--", "be", "terse"], switches)).toEqual(["--search", ...switches, "--", "be", "terse"]);
    expect(beforePrompt(["--search"], ["-c", "x"])).toEqual(["--search", "-c", "x"]);
  });

  test("its inline Codex run takes the switches as options, and a tmux pane takes them in its command", () => {
    const opts = { sessionName: "s", prompt: "p", model: "m", workingDir: "/tmp" };
    expect(codexExecArgs(opts, {})).not.toContain("-c");
    expect(codexExecArgs(opts, { [NO_MEMORY_ENV]: "1" }).join(" ")).toContain("memories.use_memories=false");
    expect(tmuxPaneCommand("claude --x", {})).toBe("claude --x");
    expect(tmuxPaneCommand("claude --x", { [NO_MEMORY_ENV]: "1" })).toMatch(/^env .*CODECAST_NO_MEMORY=1.* claude --x$/);
  });
});
