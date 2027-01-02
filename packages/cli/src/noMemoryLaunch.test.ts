import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { NO_MEMORY_ENV } from "@codecast/shared/contracts/noMemoryLaunch";
import {
  execWithoutMemory, fencedStartRefusal, gateNoMemory, launchNoMemory, startSessionRow, memoryArgs, memoryEnv, memoryThreadConfig,
  NO_MEMORY_UNKNOWN_RUN_TEXT, NO_MEMORY_UNKNOWN_START_TEXT, NO_MEMORY_UNKNOWN_TEXT, reviveEnv, triggerRunMemory, type NoMemoryServer,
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

describe("a row the server does not give", () => {
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, "no-memory-seen.json"), "utf-8")) as Record<string, boolean>;

  test("a null row (no access, a token that does not verify, an expired temporary session) uses the answer this machine saved", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: true });
    expect(await launchNoMemory(rows({ [c]: null }), c)).toBe(true);
    expect(saved()[c]).toBe(true);
  });

  test("a null row with nothing saved means with memory, and saves nothing", async () => {
    const c = id();
    expect(await launchNoMemory(rows({ [c]: null }), c)).toBe(false);
    expect(fs.existsSync(path.join(dir, "no-memory-seen.json")) && c in saved()).toBe(false);
  });

  test("a null row never turns a saved answer off, however often it comes", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: true });
    for (let i = 0; i < 3; i++) {
      // The in-flight memo is per launch: ask as a later launch does.
      expect(await readAgain(rows({ [c]: null }), c)).toBe(true);
    }
    expect(saved()[c]).toBe(true);
  });

  test("a row without the field (an older server) leaves a saved answer on, and a row that says false does not leave it off for a session never seen", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: true });
    expect(await readAgain(rows({ [c]: {} }), c)).toBe(true);
    expect(await launchNoMemory(rows({}), c, {})).toBe(true);
    expect(saved()[c]).toBe(true);
    const fresh = id();
    expect(await readAgain(rows({ [fresh]: {} }), fresh)).toBe(false);
  });

  test("a row the server gives replaces what was saved", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: false });
    expect(await readAgain(rows({ [c]: { no_memory: true } }), c)).toBe(true);
    expect(saved()[c]).toBe(true);
  });

  test("a server that cannot be asked follows the saved answer, and with none the launch cannot be told", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: true });
    expect(await readAgain(down, c)).toBe(true);
    expect(await readAgain(down, id())).toBeNull();
  });

  test("one failed read is asked again before anything falls back, and two are not", async () => {
    let reads = 0;
    const failing = (times: number): NoMemoryServer => ({ getProjectInfo: async () => { if (++reads <= times) throw new Error("query timed out"); return { no_memory: true }; } });
    expect(await launchNoMemory(failing(1), id())).toBe(true);
    expect(reads).toBe(2);
    reads = 0;
    expect(await launchNoMemory(failing(2), id())).toBeNull();
    expect(reads).toBe(2);
  });

  test("a launch spec's flag answers when the server cannot be asked and nothing is saved, and never over a saved answer or the server", async () => {
    expect(await launchNoMemory(down, id(), undefined, true)).toBe(true);
    expect(await launchNoMemory(down, id(), undefined, false)).toBe(false);
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: false });
    expect(await readAgain(down, c, true)).toBe(false);
    const d = id();
    expect(await launchNoMemory(rows({ [d]: { no_memory: true } }), d, undefined, false)).toBe(true);
    const e = id();
    expect(await launchNoMemory(rows({ [e]: { no_memory: false } }), e, undefined, true)).toBe(false);
  });
});

/** A later launch of the same conversation: the 5 second memo of an earlier read is past. */
async function readAgain(server: NoMemoryServer, c: string, fallback?: boolean): Promise<boolean | null> {
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  try { return await launchNoMemory(server, c, undefined, fallback); } finally { Date.now = realNow; }
}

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
  test("during an outage a host from an old spec without the flag comes back with memory, and one from a spec with the flag comes back without", async () => {
    const old = { KEEP: "x" };
    expect(await reviveEnv(down, id(), "claude", old, log)).toEqual(old);
    const quiet = { KEEP: "x", [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
    expect(await reviveEnv(down, id(), "claude", quiet, log)).toEqual(quiet);
  });
  test("a saved answer wins over the spec, and the server over both", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: false });
    expect(await reviveEnv(down, c, "claude", { [NO_MEMORY_ENV]: "1" }, log)).toEqual({});
    const d = id();
    expect(await reviveEnv(rows({ [d]: { no_memory: true } }), d, "claude", { KEEP: "x" }, log)).toEqual({ KEEP: "x", [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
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
    const errors: string[] = [];
    const refused = await triggerRunMemory({ ...down, setSessionError: async (_c, e) => { if (e) errors.push(e); } }, id(), "claude", log);
    expect(refused.refused).toBe(NO_MEMORY_UNKNOWN_RUN_TEXT);
    expect(errors).toEqual([]);
  });
});

describe("a start_session", () => {
  test("reads the row once for the fence check and the flag", async () => {
    const c = id();
    let reads = 0;
    const server: NoMemoryServer = { getProjectInfo: async () => { reads++; return { no_memory: true, execution_protocol_state: null }; } };
    const started = await startSessionRow(server, c, "claude", log);
    expect(reads).toBe(1);
    expect(started.protocolState).toBeFalsy();
    expect(started.nm.noMemory).toBe(true);
  });

  test("asks the flag again only when the first read gave nothing", async () => {
    const c = id();
    let reads = 0;
    const server: NoMemoryServer = { getProjectInfo: async () => { reads++; if (reads === 1) throw new Error("blip"); return { no_memory: true }; } };
    expect((await startSessionRow(server, c, "claude", log)).nm.noMemory).toBe(true);
    expect(reads).toBe(2);
  });

  test("a coordinator-owned start is reported and not gated", async () => {
    const server: NoMemoryServer = { getProjectInfo: async () => ({ execution_protocol_state: "fenced" }) };
    expect((await startSessionRow(server, id(), "claude", log)).protocolState).toBe("fenced");
  });
});

describe("a start_session that carries the flag its queue row had", () => {
  const start = (server: NoMemoryServer, c: string, asked?: unknown) => startSessionRow(server, c, "claude", log, false, asked).then((r) => r.nm);

  test("starts an ordinary session when the server cannot be asked and nothing is saved", async () => {
    const nm = await start(down, id(), false);
    expect(nm.noMemory).toBe(false);
    expect(nm.refused).toBeUndefined();
  });

  test("starts a session without memory without asking at all", async () => {
    const nm = await start(down, id(), true);
    expect(nm).toMatchObject({ noMemory: true });
    expect(nm.refused).toBeUndefined();
    expect(nm.env[NO_MEMORY_ENV]).toBe("1");
  });

  test("keeps refusing against a server that does not send it, and says the start is kept", async () => {
    const nm = await start(down, id(), undefined);
    expect(nm.refused).toBe(NO_MEMORY_UNKNOWN_START_TEXT);
    expect((await start(down, id(), "yes")).refused).toBe(NO_MEMORY_UNKNOWN_START_TEXT);
  });

  test("the server's row wins over it, and a saved true wins over a false", async () => {
    const [a, b] = [id(), id()];
    expect((await start(rows({ [a]: { no_memory: true } }), a, false)).noMemory).toBe(true);
    await launchNoMemory(rows({}), b, { no_memory: true });
    expect((await start(down, b, false)).noMemory).toBe(true);
  });

  test("a true it carries wins over a saved false, because the flag only turns on", async () => {
    const c = id();
    await launchNoMemory(rows({}), c, { no_memory: false });
    expect((await start(down, c, true)).noMemory).toBe(true);
  });

  test("a coordinator-owned start is still reported when it carries the flag", async () => {
    const server: NoMemoryServer = { getProjectInfo: async () => ({ execution_protocol_state: "fenced" }) };
    expect((await startSessionRow(server, id(), "claude", log, false, true)).protocolState).toBe("fenced");
  });
});
