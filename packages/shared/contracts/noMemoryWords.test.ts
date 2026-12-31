import { describe, expect, test } from "bun:test";
import { createTranslator } from "../i18n";
import { zhCNCatalog } from "../i18n/catalogs";
import { noMemoryMachineNote, noMemoryWords } from "./noMemoryWords";
import { NO_MEMORY_COVERAGE } from "./noMemoryLaunch";

const en = createTranslator("en");
const zh = createTranslator("zh-CN");

describe("the words beside the No memory switch", () => {
  test("an agent with a switch says its memory is off, and that this is not a sandbox", () => {
    const words = noMemoryWords("claude_code", en);
    expect(words.line).toBe("Claude memory is off. Not a sandbox.");
    expect(words.details).toContain("Covered: Claude Code's own notes (auto memory), also the notes its subagents keep.");
    expect(words.details).toContain("Not covered: CLAUDE.md files, skills and hooks still load.");
  });

  test("an agent with no switch says plainly that its own notes are not covered", () => {
    for (const agent of ["cursor", "opencode", "gemini"]) {
      const words = noMemoryWords(agent, en);
      expect(words.line).toMatch(/keeps its own notes\. Not a sandbox\.$/);
      expect(words.details.join(" ")).toContain("Covered: none.");
    }
    expect(noMemoryWords("gemini", en).details.join(" ")).toContain("GEMINI.md");
  });

  test("the words follow the agent that was picked", () => {
    const lines = ["claude_code", "codex", "grok", "gemini"].map((a) => noMemoryWords(a, en).line);
    expect(new Set(lines).size).toBe(4);
    expect(noMemoryWords("codex", en).details.join(" ")).toContain("Codex memories");
  });

  test("every phrase of the coverage table has a Simplified Chinese answer, and the words read in it", () => {
    const missing: string[] = [];
    for (const [agent, row] of Object.entries(NO_MEMORY_COVERAGE)) {
      for (const phrase of [row.covers, row.notCovered]) if (phrase && !zhCNCatalog[phrase]) missing.push(`${agent}: ${phrase}`);
    }
    expect(missing).toEqual([]);
    const words = noMemoryWords("codex", zh);
    expect(words.line).toBe("Codex 的记忆已关闭。这不是沙箱。");
    expect(words.details.join(" ")).toContain("AGENTS.md 仍会加载");
    expect(words.details.join(" ")).not.toContain("..");
  });
});

describe("the note for a machine that cannot do it", () => {
  const machine = (settings?: { no_memory_launch?: boolean }) => ({ device_id: "d1", display_name: "Studio", settings });
  test("a machine whose heartbeat says it can has no note", () => {
    expect(noMemoryMachineNote(machine({ no_memory_launch: true }), en)).toBeNull();
  });
  test("one that does not say it is named, with what to do and no promise about the server", () => {
    expect(noMemoryMachineNote(machine({}), en)).toBe("Studio does not report support for this yet. Update Codecast there.");
    expect(noMemoryMachineNote(machine(undefined), en)).toContain("Studio");
  });
  test("no known machine, no note", () => {
    expect(noMemoryMachineNote(null, en)).toBeNull();
    expect(noMemoryMachineNote(undefined, en)).toBeNull();
  });
});
