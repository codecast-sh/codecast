import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildClaudeResumeCommand, setSyncServiceForTests } from "./daemon.js";
import { extractJsonlPermissionMode } from "./resumeCommand.js";
import { claudeProjectDirName } from "./projectPathResolver.js";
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

describe("a forked session resumes its UUID copy", () => {
  test("the path returned is the copy that exists, with the mode of the original", async () => {
    const home = mkdtempSync(join(tmpdir(), "resume-copy-home-"));
    const realHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const forked = "forked-cli-0f1e2d3c";
      const folder = join(home, ".claude", "projects", claudeProjectDirName(dir));
      mkdirSync(folder, { recursive: true });
      const original = join(folder, `${forked}.jsonl`);
      writeFileSync(original, `${user("plan")}\n`);
      const built = await buildClaudeResumeCommand({ sessionId: forked, cwd: dir, jsonlPath: original, jsonlContent: user("plan"), config: null, conversationId: "conv1" });
      expect(built.resumeId).not.toBe(forked);
      expect(built.resumeJsonlPath).toBe(join(folder, `${built.resumeId}.jsonl`));
      expect(existsSync(built.resumeJsonlPath)).toBe(true);
      expect(existsSync(original)).toBe(false);
      expect(built.resumeCmd).toContain("--permission-mode plan");
    } finally {
      if (realHome === undefined) delete process.env.HOME;
      else process.env.HOME = realHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

const asks = { agent_permission_modes: { claude: "default" } };
const bypasses = { agent_permission_modes: { claude: "bypass" } };
// "--allow-dangerously-skip-permissions" only makes bypass reachable.
const inBypass = (cmd: string) => /--dangerously-skip-permissions(\s|$)|--permission-mode bypassPermissions/.test(cmd.replaceAll("--allow-dangerously-skip-permissions", ""));

type Held = { managed: boolean; permission_mode?: string } | null;
/** Resume `lines` as a session the server is asked about, answering as `check` does. */
async function held(check: () => Promise<Held>, lines: string[], config: Record<string, unknown> | null = asks) {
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
}
const unknown: [string, () => Promise<Held>][] = [
  ["no record", async () => ({ managed: false })],
  ["a record without a mode", async () => ({ managed: true })],
  ["no answer", async () => null],
  ["a failed read", async () => { throw new Error("offline"); }],
];

const rebuilt = (messages: { role: string; content: string }[] = [{ role: "user", content: "hello" }]) => generateClaudeCodeJsonl({
  conversation: { id: "c", title: "t", session_id: "s", agent_type: "claude_code", project_path: dir, model: null, message_count: 1, started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
  messages: messages.map((m) => ({ ...m, timestamp: "2026-01-01T00:00:00Z" })),
} as unknown as ExportResult, { cwd: dir }).jsonl.trimEnd().split("\n");

// A transcript rebuilt from the server copy says bypass only as a stand-in: what the session ran in is the server's to say.
describe("a rebuilt transcript", () => {
  test("of a session that ran in bypass resumes in bypass, whatever the machine is set to", async () => {
    const { cmd, asked } = await held(async () => ({ managed: false, permission_mode: "bypassPermissions" }), rebuilt());
    expect(inBypass(cmd)).toBe(true);
    expect(asked).toEqual(["conv1"]);
  });
  test.each(["plan", "acceptEdits", "default"])("of a session that ran in %s keeps it on a machine set to bypass", async (mode) => {
    const { cmd } = await held(async () => ({ managed: true, permission_mode: mode }), rebuilt(), bypasses);
    expect(cmd).toContain(`--permission-mode ${mode}`);
    expect(inBypass(cmd)).toBe(false);
  });
  test.each(unknown)("%s: it resumes in bypass, with no new prompt", async (_name, check) => {
    for (const config of [asks, bypasses, null]) expect(inBypass((await held(check, rebuilt(), config)).cmd)).toBe(true);
  });
  test("of no known conversation resumes in bypass", async () => {
    expect(inBypass(await resumeCmd(rebuilt(), { config: asks }))).toBe(true);
  });
  test("an older cast rebuilt, without the mark, resumes in the bypass it names", async () => {
    const older = rebuilt().map((line) => { const { codecastRebuilt: _, ...entry } = JSON.parse(line); return JSON.stringify(entry); });
    const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: "plan" }), older);
    expect(inBypass(cmd)).toBe(true);
    expect(asked).toEqual([]);
  });
  test("the session has since run on: the mode Claude wrote after it wins", async () => {
    const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: "bypassPermissions" }), [...rebuilt(), user("plan")]);
    expect(cmd).toContain("--permission-mode plan");
    expect(asked).toEqual([]);
  });
  test("a recorded mode wins over the stand-in also when the marked line comes after it", async () => {
    const [head, ...marked] = rebuilt();
    const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: "bypassPermissions" }), [head, user("plan"), ...marked]);
    expect(cmd).toContain("--permission-mode plan");
    expect(asked).toEqual([]);
  });
  test("a recorded mode far from both ends of a long file wins", async () => {
    const filler = Array.from({ length: 9 }, () => JSON.stringify({ type: "assistant", message: { role: "assistant", content: "x".repeat(1024 * 1024) } }));
    const { cmd } = await held(async () => null, [...rebuilt(), ...filler, user("plan"), ...filler], bypasses);
    expect(cmd).toContain("--permission-mode plan");
    expect(inBypass(cmd)).toBe(false);
  });
  test("with no user line to name a mode is still known as rebuilt", async () => {
    const lines = rebuilt([{ role: "assistant", content: "hello" }]);
    expect(lines.join("\n")).not.toContain("permissionMode");
    expect(inBypass((await held(async () => null, lines)).cmd)).toBe(true);
    expect((await held(async () => ({ managed: true, permission_mode: "plan" }), lines)).cmd).toContain("--permission-mode plan");
  });
});

describe("a rebuilt transcript with another line in front", () => {
  const front = (messages?: { role: string; content: string }[]) => [JSON.stringify({ type: "summary", summary: "t" }), ...rebuilt(messages)];
  const cases: [string, { role: string; content: string }[] | undefined][] = [["with a user line", undefined], ["with none", [{ role: "assistant", content: "hello" }]]];
  test.each(cases)("%s: it is still known as rebuilt", async (_name, messages) => {
    expect(inBypass((await held(async () => null, front(messages))).cmd)).toBe(true);
    const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: "plan" }), front(messages), bypasses);
    expect(cmd).toContain("--permission-mode plan");
    expect(asked).toEqual(["conv1"]);
  });
});

describe("a transcript codecast did not rebuild", () => {
  test("naming no mode: the machine's setting decides, and the server is not asked", async () => {
    for (const mode of ["bypassPermissions", "plan", "default"]) {
      for (const [config, bypass] of [[asks, false], [bypasses, true], [null, true]] as const) {
        const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: mode }), [user()], config);
        expect(inBypass(cmd)).toBe(bypass);
        expect(asked).toEqual([]);
      }
    }
  });
  test("naming a mode is believed without asking the server", async () => {
    const { cmd, asked } = await held(async () => ({ managed: true, permission_mode: "bypassPermissions" }), [user("plan")]);
    expect(cmd).toContain("--permission-mode plan");
    expect(asked).toEqual([]);
  });
});
