// What a launch carries for a session without memory, and that every other launch
// carries exactly what it did before.
import { describe, expect, test } from "bun:test";
import { NO_MEMORY_LINE } from "@codecast/shared/contracts/noMemoryLaunch";
import { buildCodexStableContext, buildResumeEnvPrefix, resumeLaunchLine } from "./daemon.js";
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

describe("the line of a session without memory, for the agents that take a stable block", () => {
  const countLine = (text: string) => text.split(NO_MEMORY_LINE).length - 1;

  test("with stable mode off, Codex and Grok get the line alone and no card is recorded for it", async () => {
    const built = await buildCodexStableContext({ stable_mode: "off" } as any, "/tmp", { no_memory: true });
    expect(built?.text).toBe(NO_MEMORY_LINE);
    expect(built?.data.items).toEqual([]);
  });

  test("with stable mode off, a session with memory gets nothing", async () => {
    expect(await buildCodexStableContext({ stable_mode: "off" } as any, "/tmp", { no_memory: false })).toBeUndefined();
    expect(await buildCodexStableContext(null, "/tmp", undefined)).toBeUndefined();
  });

  test("with stable mode on, the block carries the line once", async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    try {
      const built = await buildCodexStableContext({ stable_mode: "solo", auth_token: "t", convex_url: "https://example.cloud" } as any, "/tmp", { no_memory: true });
      expect(countLine(built?.text ?? "")).toBe(1);
    } finally { globalThis.fetch = saved; }
  });

  test("a launch's own off preference turns the block off even where the machine has it on, and the line still comes", async () => {
    const built = await buildCodexStableContext({ stable_mode: "solo" } as any, "/tmp", { stable_mode: "off", no_memory: true });
    expect(built?.text).toBe(NO_MEMORY_LINE);
  });
});

describe("the resume line", () => {
  const base = { agentType: "claude" as const, cwd: "/tmp", pane: "p", sessionId: "s1", resumeAccountPrefix: "", resumeCmd: "claude --resume s1" };

  test("carries the line's words after the resume command only when it was given them, and is otherwise the line it always was", () => {
    const mask = (line: string) => line.replace(/CODECAST_LAUNCH_TOKEN=\w+/, "CODECAST_LAUNCH_TOKEN=T");
    const plain = mask(resumeLaunchLine(base));
    expect(mask(resumeLaunchLine({ ...base, lineWords: "" }))).toBe(plain);
    const quiet = resumeLaunchLine({ ...base, noMemory: true, lineWords: ' --append-system-prompt "$(cat /f)"' });
    expect(quiet.endsWith('claude --resume s1 --append-system-prompt "$(cat /f)"')).toBe(true);
    expect(quiet.split("--append-system-prompt")).toHaveLength(2);
  });

  test("leaves a person's own appended prompt in charge: Claude keeps only the last one", () => {
    for (const own of ['--append-system-prompt "be brief"', "--append-system-prompt=brief", "--append-system-prompt-file /p.md"]) {
      const line = resumeLaunchLine({ ...base, resumeCmd: `claude --resume s1 ${own}`, noMemory: true, lineWords: ' --append-system-prompt "$(cat /f)"' });
      expect(line.endsWith(own)).toBe(true);
      expect(line).toContain("CODECAST_NO_MEMORY=1");
    }
  });
});
