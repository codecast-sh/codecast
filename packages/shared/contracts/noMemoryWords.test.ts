import { describe, expect, test } from "bun:test";
import { createTranslator } from "../i18n";
import { zhCNCatalog } from "../i18n/catalogs";
import { machineLackingNoMemory, noMemoryMachineNote, noMemoryWords } from "./noMemoryWords";
import { NO_MEMORY_COVERAGE } from "./noMemoryLaunch";
import { agentDisplayName, fromConvexAgentType } from "./agentClients";

const en = createTranslator("en");
const zh = createTranslator("zh-CN");

const rows = Object.keys(NO_MEMORY_COVERAGE).map((id) => ({ id, agentType: id === "claude" ? "claude_code" : id }));

describe("the words beside the No memory switch", () => {
  test("an agent with a switch says its own notes are off, and that this is not a sandbox", () => {
    const words = noMemoryWords("claude_code", en);
    expect(words.line).toBe("Claude's own notes are off. Not a sandbox.");
    expect(words.details[0]).toBe("Codecast shows this session no other session, and shows it to no later one.");
    expect(words.details).toContain("Claude Code's auto memory is off, and so are the notes its subagents keep.");
    expect(words.details).toContain("CLAUDE.md files, skills and hooks still load.");
  });

  test("an agent with no switch says its notes are not turned off, and never that it keeps any", () => {
    for (const agent of ["cursor", "opencode", "gemini", "pi", "muse", "antigravity"]) {
      const words = noMemoryWords(agent, en);
      expect(words.line).toMatch(/'s own notes are not turned off\. Not a sandbox\.$/);
      expect(words.details[1]).toMatch(/'s own notes are not turned off\.$/);
      expect([words.line, ...words.details].join(" ")).not.toMatch(/keeps? (its|any|own)/i);
    }
    expect(noMemoryWords("gemini", en).details.join(" ")).toContain("GEMINI.md");
  });

  test("the words follow the agent that was picked", () => {
    const lines = ["claude_code", "codex", "grok", "gemini"].map((a) => noMemoryWords(a, en).line);
    expect(new Set(lines).size).toBe(4);
    expect(noMemoryWords("codex", en).details.join(" ")).toContain("Codex neither reads its memories");
  });

  // Every row of the table, in both languages, must read as whole sentences: the table's phrases are sentences, so no label can
  // stack a colon on a colon or put a capital after one, and no detail starts mid-sentence.
  test.each(rows)("the $id row reads as clean sentences in English and Simplified Chinese", ({ agentType }) => {
    for (const [name, tr, end] of [["en", en, /[.!?]$/], ["zh-CN", zh, /[.!?\u3002]$/]] as const) {
      const words = noMemoryWords(agentType, tr);
      for (const text of [words.line, ...words.details]) {
        expect(text, `${agentType} ${name}`).toMatch(end);
        expect(text, `${agentType} ${name}`).not.toMatch(/[:\uFF1A][^\n]*[:\uFF1A]/);
        expect(text, `${agentType} ${name}`).not.toMatch(/[:\uFF1A]\s*[A-Z]/);
        expect(text, `${agentType} ${name}`).not.toMatch(/\.\.|\u3002\u3002|[.\u3002]\s*[.\u3002]/);
        expect(text, `${agentType} ${name}`).not.toMatch(/Covered|Not covered|\{|\}/);
        // A sentence starts with a capital, except where it starts with the agent's own name, which pi spells in lower case.
        if (!text.startsWith(agentDisplayName(agentType))) expect(text, `${agentType} ${name}`).not.toMatch(/^[a-z]/);
      }
      if (name === "en") expect(words.details).toHaveLength(NO_MEMORY_COVERAGE[fromConvexAgentType(agentType)] ? 4 : 3);
    }
  });

  test("every phrase of the coverage table has a Simplified Chinese answer, and the words read in it", () => {
    const missing: string[] = [];
    for (const [agent, row] of Object.entries(NO_MEMORY_COVERAGE)) {
      for (const phrase of [row.covers, row.notCovered]) if (phrase && !zhCNCatalog[phrase]) missing.push(`${agent}: ${phrase}`);
    }
    expect(missing).toEqual([]);
    const words = noMemoryWords("codex", zh);
    expect(words.line).toBe("Codex 自己的笔记已关闭。这不是沙箱。");
    expect(words.details.join(" ")).toContain("AGENTS.md 仍会加载。");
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

describe("a machine without a name, and the one selector", () => {
  test("a machine with no name is \"That machine\", never its raw id", () => {
    const note = noMemoryMachineNote({ device_id: "dev-9f3a-raw", settings: {} }, en);
    expect(note).toBe("That machine does not report support for this yet. Update Codecast there.");
    expect(note).not.toContain("dev-9f3a-raw");
    expect(noMemoryMachineNote({ device_id: "dev-9f3a-raw", settings: {} }, zh)).toContain("该设备");
  });
  const roster = [
    { device_id: "a", display_name: "Studio", settings: {} },
    { device_id: "b", display_name: "Mini", settings: { no_memory_launch: true } },
  ];
  test("it names nothing until the roster has been read live", () => {
    expect(machineLackingNoMemory(roster, false, "a")).toBeNull();
    expect(machineLackingNoMemory(roster, true, "a")?.display_name).toBe("Studio");
  });
  test("it names nothing for a machine that reports it, an unknown one, or none", () => {
    expect(machineLackingNoMemory(roster, true, "b")).toBeNull();
    expect(machineLackingNoMemory(roster, true, "zzz")).toBeNull();
    expect(machineLackingNoMemory(roster, true, null)).toBeNull();
    expect(machineLackingNoMemory(roster, true, undefined)).toBeNull();
  });
});
