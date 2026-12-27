import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildClaudeResumeCommand, setSyncServiceForTests } from "./daemon.js";
import { extractJsonlPermissionMode } from "./resumeCommand.js";
import { generateClaudeCodeJsonl, type ExportResult } from "./jsonlGenerator.js";

const dir = mkdtempSync(join(tmpdir(), "resume-permission-mode-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const user = (permissionMode?: string) =>
  JSON.stringify({ type: "user", ...(permissionMode && { permissionMode }), message: { role: "user", content: "hi" } });
const modeChange = (permissionMode: string) => JSON.stringify({ type: "permission-mode", permissionMode });

async function resumeCmd(lines: string[], extra: { permissionMode?: string; config?: Record<string, unknown> | null; headOnly?: boolean; conversationId?: string } = {}) {
  const jsonlPath = join(dir, "t.jsonl");
  writeFileSync(jsonlPath, lines.join("\n"));
  const jsonlContent = extra.headOnly ? lines[0] : lines.join("\n");
  const { resumeCmd } = await buildClaudeResumeCommand({
    sessionId: "11111111-2222-3333-4444-555555555555", cwd: dir, jsonlPath, jsonlContent,
    config: (extra.config ?? null) as never, permissionMode: extra.permissionMode, conversationId: extra.conversationId,
  });
  return resumeCmd;
}

describe("extractJsonlPermissionMode reads the latest mode", () => {
  test("a later user line wins over the first", () => {
    expect(extractJsonlPermissionMode([user("bypassPermissions"), user("auto")].join("\n"))).toBe("auto");
  });
  test("a later permission-mode line wins over the first user line", () => {
    expect(extractJsonlPermissionMode([user("bypassPermissions"), modeChange("plan")].join("\n"))).toBe("plan");
  });
  test("lines without a mode do not erase the last one seen", () => {
    expect(extractJsonlPermissionMode([user("auto"), user()].join("\n"))).toBe("auto");
  });
});

describe("a resume keeps the mode the session ended in", () => {
  test("first line bypass, latest auto: resumes in auto", async () => {
    const cmd = await resumeCmd([user("bypassPermissions"), user("auto")]);
    expect(cmd).toContain("--permission-mode auto");
    expect(cmd).not.toContain("--dangerously-skip-permissions");
  });
  test("a latest mode beyond the head the daemon reads still wins", async () => {
    const cmd = await resumeCmd([user("bypassPermissions"), user("auto")], { headOnly: true });
    expect(cmd).toContain("--permission-mode auto");
  });
  test("bypass throughout: unchanged, --dangerously-skip-permissions", async () => {
    const cmd = await resumeCmd([user("bypassPermissions"), user("bypassPermissions")]);
    expect(cmd).toContain("--dangerously-skip-permissions");
    expect(cmd).not.toContain("--permission-mode");
  });
  test("no recorded mode: the machine default", async () => {
    expect(await resumeCmd([user()])).toContain("--permission-mode bypassPermissions");
  });
  test("a mode the backend reported still wins over the transcript", async () => {
    const cmd = await resumeCmd([user("bypassPermissions"), user("auto")], { permissionMode: "plan" });
    expect(cmd).toContain("--permission-mode plan");
    expect(cmd).not.toContain("--permission-mode auto");
  });
  test("claude_args keeps precedence over the transcript's latest mode", async () => {
    const cmd = await resumeCmd([user("bypassPermissions"), user("auto")], { config: { claude_args: "--permission-mode acceptEdits" } });
    expect(cmd).toContain("--permission-mode acceptEdits");
    expect(cmd).not.toContain("--permission-mode auto");
  });
});

// A transcript rebuilt from the server copy records nobody's choice of mode, so the machine's setting decides.
describe("a rebuilt transcript resumes in the mode this machine is set to", () => {
  const rebuilt = () => generateClaudeCodeJsonl({
    conversation: { id: "c", title: "t", session_id: "s", agent_type: "claude_code", project_path: dir, model: null, message_count: 1, started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
    messages: [{ role: "user", content: "hello", timestamp: "2026-01-01T00:00:00Z" }],
  } as unknown as ExportResult, { cwd: dir }).jsonl.trimEnd().split("\n");

  test("set to ask: it asks", async () => {
    const cmd = await resumeCmd(rebuilt(), { config: { agent_permission_modes: { claude: "default" } } });
    expect(cmd).not.toMatch(/(^|\s)--dangerously-skip-permissions/);
    expect(cmd).not.toContain("--permission-mode bypassPermissions");
  });
  test.each([["set to bypass", { agent_permission_modes: { claude: "bypass" } }], ["not set", null]] as const)("%s: it stays in bypass", async (_name, config) => {
    expect(await resumeCmd(rebuilt(), { config })).toMatch(/--dangerously-skip-permissions|--permission-mode bypassPermissions/);
  });
  test("claude_args that name a mode decide it", async () => {
    const cmd = await resumeCmd(rebuilt(), { config: { claude_args: "--permission-mode acceptEdits" } });
    expect(cmd).toContain("--permission-mode acceptEdits");
    expect(cmd).not.toContain("--dangerously-skip-permissions");
  });

  describe("with a mode the server holds for the session", () => {
    const asks = { agent_permission_modes: { claude: "default" } };
    const held = async (check: () => Promise<{ managed: boolean; permission_mode?: string } | null>, lines = rebuilt(), config: Record<string, unknown> | null = asks) => {
      const asked: string[] = [];
      setSyncServiceForTests({
        getProjectInfo: async () => null,
        pinForResume: async () => null,
        checkManagedSession: async (id: string) => { asked.push(id); return check(); },
      } as never);
      try {
        return { cmd: await resumeCmd(lines, { config, conversationId: "conv1" }), asked };
      } finally {
        setSyncServiceForTests(null);
      }
    };
    const bypass = /--dangerously-skip-permissions(\s|$)|--permission-mode bypassPermissions/;
    // "--allow-dangerously-skip-permissions" only makes bypass reachable.
    const inBypass = (cmd: string) => bypass.test(cmd.replaceAll("--allow-dangerously-skip-permissions", ""));

    test("a session that ran in bypass stays there, whatever the machine is set to", async () => {
      const { cmd, asked } = await held(async () => ({ managed: false, permission_mode: "bypassPermissions" }));
      expect(inBypass(cmd)).toBe(true);
      expect(asked).toEqual(["conv1"]);
    });
    test.each(["plan", "acceptEdits", "default"])("a session that ran in %s keeps it on a machine set to bypass", async (mode) => {
      const { cmd } = await held(async () => ({ managed: true, permission_mode: mode }), rebuilt(), { agent_permission_modes: { claude: "bypass" } });
      expect(cmd).toContain(`--permission-mode ${mode}`);
      expect(inBypass(cmd)).toBe(false);
    });
    const unknown: [string, Parameters<typeof held>[0]][] = [
      ["no record", async () => ({ managed: false })],
      ["no answer", async () => null],
      ["a failed read", async () => { throw new Error("offline"); }],
    ];
    test.each(unknown)("%s: the machine's setting decides", async (_name, check) => {
      expect(inBypass((await held(check)).cmd)).toBe(false);
      expect(inBypass((await held(check, rebuilt(), { agent_permission_modes: { claude: "bypass" } })).cmd)).toBe(true);
    });
    test("a transcript that names a mode is believed without asking the server", async () => {
      const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: "bypassPermissions" }), [user("plan")]);
      expect(cmd).toContain("--permission-mode plan");
      expect(asked).toEqual([]);
    });
  });
});
