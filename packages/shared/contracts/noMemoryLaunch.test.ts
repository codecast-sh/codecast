import { describe, expect, test } from "bun:test";
import { AGENT_CLIENTS } from "./agentClients";
import { NO_MEMORY_COVERAGE, NO_MEMORY_ENV, NO_MEMORY_LINE, isNoMemoryRefusal, noMemoryRefusalText, noMemorySwitches, projectWithoutMemory } from "./noMemoryLaunch";
import { projectContextBlock, type ProjectContext } from "./projectContext";

const project: ProjectContext = {
  id: "k1", short_id: "pj-abc", title: "Checkout rewrite", goal: "Ship the new checkout", success_metrics: [],
  instructions: "Use bun.", memory: [{ id: "d1", title: "Stripe keys", gist: "live keys are in Vault" }], memory_more: 3,
  main_session: { short_id: "jx7main", title: "Checkout lead" }, is_main: false,
};

describe("what each agent gets for a session without memory", () => {
  test("every agent client has a row, with the source it was read from", () => {
    for (const agent of Object.keys(AGENT_CLIENTS)) {
      const row = NO_MEMORY_COVERAGE[agent as keyof typeof NO_MEMORY_COVERAGE];
      expect(row).toBeDefined();
      expect(row.source.length).toBeGreaterThan(8);
      expect(row.notCovered.length).toBeGreaterThan(0);
    }
  });

  test("an agent with a switch says what it covers, and one without says it keeps what it keeps", () => {
    for (const [agent, row] of Object.entries(NO_MEMORY_COVERAGE)) {
      const hasSwitch = !!(row.env || row.args || row.threadConfig);
      expect([agent, !!row.covers]).toEqual([agent, hasSwitch]);
    }
  });

  test("the switches are the documented ones and nothing else", () => {
    expect(noMemorySwitches("claude")).toEqual({ env: { [NO_MEMORY_ENV]: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, args: [], threadConfig: {} });
    expect(noMemorySwitches("grok").env).toEqual({ [NO_MEMORY_ENV]: "1", GROK_MEMORY: "0" });
    const codex = noMemorySwitches("codex");
    expect(codex.args).toEqual(["-c", "memories.use_memories=false", "-c", "memories.generate_memories=false"]);
    expect(codex.threadConfig).toEqual({ "memories.use_memories": false, "memories.generate_memories": false });
    expect(codex.env).toEqual({ [NO_MEMORY_ENV]: "1" });
  });

  test("an agent whose docs name no switch gets only the flag for codecast's own hooks", () => {
    for (const agent of ["gemini", "cursor", "opencode", "pi", "muse", "antigravity"] as const) {
      expect(noMemorySwitches(agent)).toEqual({ env: { [NO_MEMORY_ENV]: "1" }, args: [], threadConfig: {} });
    }
  });
});

describe("the project block of a session without memory", () => {
  test("keeps the goal and instructions and loses the pinned docs and the way to add to them", () => {
    const text = projectContextBlock({ ...project, no_memory: true }, { nonce: "n1" });
    expect(text).toContain("Goal: Ship the new checkout");
    expect(text).toContain("Use bun.");
    expect(text).not.toContain("Stripe keys");
    expect(text).not.toContain("cast project remember");
  });

  test("the same project in a session with memory still lists its docs", () => {
    const text = projectContextBlock(project, { nonce: "n1" });
    expect(text).toContain("Stripe keys");
    expect(text).toContain("cast project remember");
  });

  test("a hook's project context is stripped only where the environment names the flag", () => {
    expect(projectWithoutMemory(project, {})).toBe(project);
    const stripped = projectWithoutMemory(project, { [NO_MEMORY_ENV]: "1" })!;
    expect(stripped.memory).toEqual([]);
    expect(stripped.memory_more).toBe(0);
    expect(stripped.no_memory).toBe(true);
    expect(projectWithoutMemory(null, { [NO_MEMORY_ENV]: "1" })).toBeNull();
  });

  test("the one line that replaces the memory guidance says the commands are refused", () => {
    expect(NO_MEMORY_LINE).toContain("without memory");
    expect(NO_MEMORY_LINE).toContain("cast search");
    expect(NO_MEMORY_LINE).toContain("refused");
  });
});

describe("the refusal of a session without memory on a machine that cannot start one", () => {
  test("it names the machine, and a machine with no name is \"That machine\"", () => {
    expect(noMemoryRefusalText("Studio")).toStartWith("Studio cannot start a session without memory yet. If its Codecast is older");
    expect(noMemoryRefusalText(undefined)).toStartWith("That machine cannot start a session without memory yet.");
    expect(noMemoryRefusalText("")).toStartWith("That machine cannot");
  });
  test("the one test for it knows its own sentence, with or without the server's wrapping, and nothing else", () => {
    expect(isNoMemoryRefusal(noMemoryRefusalText("Studio"))).toBe(true);
    expect(isNoMemoryRefusal(`[Request ID: x] Server Error Uncaught Error: ${noMemoryRefusalText(undefined)} at handler (a.ts:1:1)`)).toBe(true);
    for (const other of ["Pick a folder first", "Not authorized", "", undefined, null, 7]) expect(isNoMemoryRefusal(other)).toBe(false);
  });
});
