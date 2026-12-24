// What a launch carries for a session without memory, and that every other launch
// carries exactly what it did before.
import { describe, expect, test } from "bun:test";
import { buildResumeEnvPrefix } from "./daemon.js";
import { noMemoryEnvPrefix } from "./agentEnv.js";

const AGENTS = ["claude", "codex", "grok", "gemini", "cursor", "opencode", "pi", "muse", "antigravity"] as const;

describe("the env of a resume line", () => {
  test("a session with memory gets the line it always got, for every agent", () => {
    for (const agent of AGENTS) {
      const before = buildResumeEnvPrefix(agent, undefined, "tok123");
      expect(buildResumeEnvPrefix(agent, undefined, "tok123", { noMemory: false })).toBe(before);
      expect(before).not.toContain("MEMORY");
    }
  });

  test("a session without memory gets the same line with the agent's switches added", () => {
    const plain = buildResumeEnvPrefix("claude", undefined, "tok123");
    const quiet = buildResumeEnvPrefix("claude", undefined, "tok123", { noMemory: true });
    expect(quiet).toContain("CODECAST_NO_MEMORY=1");
    expect(quiet).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
    expect(quiet.replace(" CODECAST_NO_MEMORY=1", "").replace(" CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", "")).toBe(plain);
    expect(buildResumeEnvPrefix("grok", undefined, "tok123", { noMemory: true })).toContain("GROK_MEMORY=0");
  });

  test("Codex's switches are arguments, so its env carries only the flag", () => {
    const quiet = buildResumeEnvPrefix("codex", undefined, "tok123", { noMemory: true });
    expect(quiet).toContain("CODECAST_NO_MEMORY=1");
    expect(quiet).not.toContain("memories");
  });
});

describe("noMemoryEnvPrefix", () => {
  test("is nothing for a session with memory, and words a shell line takes for one without", () => {
    expect(noMemoryEnvPrefix("claude", false)).toBe("");
    expect(noMemoryEnvPrefix("claude", true)).toBe(" CODECAST_NO_MEMORY=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
    expect(noMemoryEnvPrefix("gemini", true)).toBe(" CODECAST_NO_MEMORY=1");
  });
});
