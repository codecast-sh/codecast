import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildClaudeResumeCommand } from "./daemon.js";
import { extractJsonlPermissionMode } from "./resumeCommand.js";
import { generateClaudeCodeJsonl, type ExportResult } from "./jsonlGenerator.js";

const dir = mkdtempSync(join(tmpdir(), "resume-permission-mode-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const user = (permissionMode?: string) =>
  JSON.stringify({ type: "user", ...(permissionMode && { permissionMode }), message: { role: "user", content: "hi" } });
const modeChange = (permissionMode: string) => JSON.stringify({ type: "permission-mode", permissionMode });

async function resumeCmd(lines: string[], extra: { permissionMode?: string; config?: Record<string, unknown> | null; headOnly?: boolean } = {}) {
  const jsonlPath = join(dir, "t.jsonl");
  writeFileSync(jsonlPath, lines.join("\n"));
  const jsonlContent = extra.headOnly ? lines[0] : lines.join("\n");
  const { resumeCmd } = await buildClaudeResumeCommand({
    sessionId: "11111111-2222-3333-4444-555555555555", cwd: dir, jsonlPath, jsonlContent,
    config: (extra.config ?? null) as never, permissionMode: extra.permissionMode,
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
});
