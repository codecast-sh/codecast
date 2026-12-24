import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { NO_MEMORY_ENV } from "@codecast/shared/contracts/noMemoryLaunch";
import {
  execWithoutMemory, fencedStartRefusal, gateNoMemory, launchNoMemory, memoryArgs, memoryEnv, memoryThreadConfig,
  NO_MEMORY_UNKNOWN_TEXT, reviveEnv, triggerRunMemory, type NoMemoryServer,
} from "./noMemoryLaunch.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

let dir = "";
let savedDir: string | undefined;
let n = 0;
const id = () => `conv${++n}`;
const log = () => {};

beforeEach(() => {
  savedDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-memory-launch-"));
  pointCodecastDir(dir);
});
afterEach(() => {
  if (savedDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = savedDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const rows = (answers: Record<string, { no_memory?: boolean } | null>, errors: string[] = []): NoMemoryServer => ({
  getProjectInfo: async (c) => { if (!(c in answers)) throw new Error("server unreachable"); return answers[c]; },
  setSessionError: async (_c, e) => { if (e) errors.push(e); },
});
const down: NoMemoryServer = { getProjectInfo: async () => { throw new Error("server unreachable"); } };

describe("the flag at a launch", () => {
  test("comes from the server row, each conversation by its own", async () => {
    const [a, b, c] = [id(), id(), id()];
    const server = rows({ [a]: { no_memory: true }, [b]: { no_memory: false }, [c]: null });
    expect(await launchNoMemory(server, a)).toBe(true);
    expect(await launchNoMemory(server, b)).toBe(false);
    expect(await launchNoMemory(server, c)).toBe(false);
  });

  test("a session with no conversation yet (the person's own terminal) starts as today", async () => {
    expect(await launchNoMemory(down, undefined)).toBe(false);
    const gate = await gateNoMemory(down, undefined, "claude", log);
    expect(gate).toMatchObject({ noMemory: false, env: {}, args: [] });
    expect(gate.refused).toBeUndefined();
  });

  test("a row the caller already read is used without another read", async () => {
    expect(await launchNoMemory(down, id(), { no_memory: true })).toBe(true);
    expect(await launchNoMemory(down, id(), { no_memory: false })).toBe(false);
  });

  test("an answer seen before is kept for a launch while the server is unreachable", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: true });
    expect(await launchNoMemory(down, c)).toBe(true);
    const d = id();
    await launchNoMemory(rows({}), d, { no_memory: false });
    expect(await launchNoMemory(down, d)).toBe(false);
  });

  test("when it cannot be told and nothing earlier is kept, the launch is refused, and the session says why", async () => {
    const errors: string[] = [];
    const c = id();
    const gate = await gateNoMemory({ ...down, setSessionError: async (_c, e) => { if (e) errors.push(e); } }, c, "claude", log);
    expect(gate.refused).toBe(NO_MEMORY_UNKNOWN_TEXT);
    expect(gate.env).toEqual({});
    expect(errors).toEqual([NO_MEMORY_UNKNOWN_TEXT]);
  });

  test("a quiet gate refuses without writing on the session (the resume of a pane that is still alive)", async () => {
    const errors: string[] = [];
    const gate = await gateNoMemory({ ...down, setSessionError: async (_c, e) => { if (e) errors.push(e); } }, id(), "claude", log, { quiet: true });
    expect(gate.refused).toBe(NO_MEMORY_UNKNOWN_TEXT);
    expect(errors).toEqual([]);
  });

  test("an answer is not kept past the failure of its own read", async () => {
    const c = id();
    let up = false;
    const server: NoMemoryServer = { getProjectInfo: async () => { if (!up) throw new Error("down"); return { no_memory: true }; } };
    expect(await launchNoMemory(server, c)).toBeNull();
    up = true;
    expect(await launchNoMemory(server, c)).toBe(true);
  });
});

describe("what a launch is given", () => {
  test("a session with memory gets nothing added, for every agent", () => {
    for (const agent of ["claude", "codex", "grok", "gemini", "cursor", "opencode", "pi", "muse", "antigravity"] as const) {
      expect(memoryEnv(agent, false)).toEqual({});
      expect(memoryArgs(agent, false)).toEqual([]);
    }
    const config = { sandbox: "read-only" };
    expect(memoryThreadConfig(false, config)).toBe(config);
    expect(memoryThreadConfig(false, undefined)).toBeUndefined();
  });

  test("a session without memory gets the agent's switches and the flag for the hooks", async () => {
    const c = id();
    const server = rows({ [c]: { no_memory: true } });
    const claude = await gateNoMemory(server, c, "claude", log);
    expect(claude.env).toEqual({ [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    const codex = await gateNoMemory(server, c, "codex", log);
    expect(codex.args).toEqual(["-c", "memories.use_memories=false", "-c", "memories.generate_memories=false"]);
    expect(codex.config({ sandbox: "read-only" }).config).toEqual({ sandbox: "read-only", "memories.use_memories": false, "memories.generate_memories": false });
    const plain = await gateNoMemory(rows({ [id()]: { no_memory: false } }), "x", "claude", log, { known: { no_memory: false } });
    expect(plain.config(undefined)).toEqual({});
    expect(plain.config({ sandbox: "read-only" })).toEqual({ config: { sandbox: "read-only" } });
  });
});

describe("cast exec", () => {
  const launch = { agent: "claude" as const, binary: "claude", binaryArgs: ["-p", "hi"] };
  test("runs as it does today unless the caller's environment names the flag", () => {
    expect(execWithoutMemory(launch, {})).toEqual({ binary: "claude", binaryArgs: ["-p", "hi"] });
  });
  test("a caller without memory gives its child the same terms", () => {
    const r = execWithoutMemory(launch, { [NO_MEMORY_ENV]: "1" });
    expect(r.binary).toBe("env");
    expect(r.binaryArgs).toEqual([`${NO_MEMORY_ENV}=1`, "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", "claude", "-p", "hi"]);
  });
  test("Codex's switches follow its exec subcommand", () => {
    const r = execWithoutMemory({ agent: "codex", binary: "codex", binaryArgs: ["exec", "hi"] }, { [NO_MEMORY_ENV]: "1" });
    expect(r.binaryArgs).toEqual([`${NO_MEMORY_ENV}=1`, "codex", "exec", "-c", "memories.use_memories=false", "-c", "memories.generate_memories=false", "hi"]);
  });
});

describe("a revived SDK host", () => {
  test("takes the flag from the row now, not from the spec saved at the first start", async () => {
    const saved = { [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", KEEP: "x" };
    const c = id();
    expect(await reviveEnv(rows({ [c]: { no_memory: false } }), c, "claude", saved, log)).toEqual({ KEEP: "x" });
    const d = id();
    expect(await reviveEnv(rows({ [d]: { no_memory: true } }), d, "claude", { KEEP: "x" }, log)).toEqual({ KEEP: "x", [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });
  test("is not revived when the row cannot be read and nothing earlier is kept", async () => {
    await expect(reviveEnv(down, id(), "claude", {}, log)).rejects.toThrow(NO_MEMORY_UNKNOWN_TEXT);
  });
});

describe("the fenced runtime and trigger runs", () => {
  test("the fenced runtime refuses a session without memory, and one it cannot tell about", async () => {
    const a = id(), b = id();
    expect(await fencedStartRefusal(rows({ [a]: { no_memory: false } }), a, log)).toBeUndefined();
    expect(await fencedStartRefusal(rows({ [b]: { no_memory: true } }), b, log)).toMatchObject({ code: "NO_MEMORY_UNSUPPORTED" });
    expect(await fencedStartRefusal(down, id(), log)).toMatchObject({ code: "NO_MEMORY_UNKNOWN" });
  });
  test("a trigger run takes the flag of the session that set the trigger", async () => {
    const c = id();
    const run = await triggerRunMemory(rows({ [c]: { no_memory: true } }), c, "claude", log);
    expect(run.env[NO_MEMORY_ENV]).toBe("1");
    expect((await triggerRunMemory(down, undefined, "claude", log)).env).toEqual({});
  });
});
