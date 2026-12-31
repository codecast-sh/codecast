// A start_session whose no-memory question the server could not answer. The refusal ends the command, but its worktree,
// model, effort, definition and tool limits ride only in that command, so the start is kept whole (accountStartHold.ts) and
// the delivery of the first message runs it again once the server answers, as it does for a start refused for its account.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { refusedStart } from "./accountStartHold.js";
import { codecastPath } from "./codecastDir.js";
import { NO_MEMORY_UNKNOWN_START_TEXT } from "./noMemoryLaunch.js";
import { BlankStartHoldError } from "./terminalHold.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { accountStartDaemon } from "./test-helpers/accountStartDaemon.js";

const SESSION = "11111111-2222-4333-8444-555555555555";
let dir: IsolatedCodecastDir;
let repo: string;
let n = 0;
let conv: string;
let down = true;
beforeEach(() => {
  dir = isolateCodecastDir();
  conv = `nm${process.pid}x${++n}`;
  down = true;
  repo = path.join(codecastPath("."), "project");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
});
afterEach(() => dir.restore());

const daemon = () => accountStartDaemon({ conv, repo }, {
  projectInfo: async () => { if (down) throw new Error("server unreachable"); return { no_memory: false }; },
});
const start = (more: object = {}) => ({
  conversation_id: conv, session_id: SESSION, agent_type: "claude_code", project_path: repo,
  isolated: true, worktree_name: "fix-login", model: "opus", effort: "high",
  definition: { name: "reviewer", description: "Reviews", system_prompt: "Review only.", disallowed_tools: ["Bash", "Write"] },
  ...more,
});
const held = async (run: Promise<unknown>) => {
  const err = await run.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(BlankStartHoldError);
  return err as BlankStartHoldError;
};

describe("a start the server could not answer the no-memory question for", () => {
  test("is kept as it was asked, and the first message starts it whole once the server answers", async () => {
    const d = await daemon();
    const asked = start();
    await d.start("cmd-1", asked);
    expect(d.reports).toEqual([{ id: "cmd-1", error: NO_MEMORY_UNKNOWN_START_TEXT }]);
    expect(d.errors.at(-1)).toBe(NO_MEMORY_UNKNOWN_START_TEXT);
    expect(JSON.parse(refusedStart(conv)!.args)).toEqual(asked);
    expect(refusedStart(conv)!.id).toBe("cmd-1");
    expect(d.panes).toEqual([]);

    const hold = await held(d.deliver());
    expect(hold.holdReason).toBe("its start did not come up; it is tried again within 5 minutes");
    expect(d.panes).toEqual([]);

    down = false;
    const entry = await d.deliver();
    const worktree = path.join(repo, ".worktrees", "fix-login");
    expect(entry?.worktreePath).toBe(worktree);
    expect(d.panes).toEqual([worktree]);
    expect(d.typed).toHaveLength(1);
    expect(d.typed[0]).toMatch(/--model '?opus/);
    expect(d.typed[0]).toContain("--effort high");
    expect(d.typed[0]).toContain("'--disallowedTools' 'Bash' 'Write'");
    expect(d.typed[0]).toContain("--permission-mode");
    const prompt = /--append-system-prompt "\$\(cat ([^);]+)/.exec(d.typed[0]);
    expect(readFileSync(prompt![1], "utf8")).toContain("Review only.");
    // Spent once it is up: a later message finds no saved start to run.
    expect(refusedStart(conv)).toBeNull();
    expect(d.reports.at(-1)).toEqual({ id: "cmd-1", error: undefined });
  });

  test("is kept once through a second refusal while the server is still down, and spent once when it is up", async () => {
    const d = await daemon();
    await d.start("cmd-1", start());
    await held(d.deliver());
    await held(d.deliver());
    const saved = JSON.parse(readFileSync(codecastPath("refused-account-starts.json"), "utf8"));
    expect(Object.keys(saved)).toEqual([conv]);
    expect(saved[conv].id).toBe("cmd-1");
    down = false;
    await d.deliver();
    await d.deliver().catch(() => {});
    expect(d.panes).toHaveLength(1);
    expect(refusedStart(conv)).toBeNull();
  });

  test("a later start of the same conversation replaces it and carries the worktree and definition it did not name", async () => {
    const d = await daemon();
    await d.start("cmd-1", start());
    await d.start("cmd-2", { conversation_id: conv, session_id: SESSION, agent_type: "claude_code", project_path: repo, model: "sonnet" });
    const saved = refusedStart(conv)!;
    expect(saved.id).toBe("cmd-2");
    expect(JSON.parse(saved.args)).toMatchObject({ model: "sonnet", isolated: true, worktree_name: "fix-login", definition: { name: "reviewer" } });
    down = false;
    expect((await d.deliver())?.worktreePath).toEndWith("fix-login");
  });

  test("says what happens to it, not only that it did not start", () => {
    expect(NO_MEMORY_UNKNOWN_START_TEXT).toContain("kept");
    expect(NO_MEMORY_UNKNOWN_START_TEXT).toContain("first message");
  });
});

describe("a start that carries the flag its queue row had", () => {
  test("starts an ordinary session at once when the server is away, with everything it asked for", async () => {
    const d = await daemon();
    await d.start("cmd-1", start({ no_memory: false }));
    expect(d.reports).toEqual([{ id: "cmd-1", error: undefined }]);
    expect(refusedStart(conv)).toBeNull();
    expect(d.panes).toEqual([path.join(repo, ".worktrees", "fix-login")]);
    expect(d.typed[0]).toMatch(/--model '?opus/);
  });

  test("starts a session without memory at once, with its switches", async () => {
    const d = await daemon();
    await d.start("cmd-1", start({ no_memory: true }));
    expect(d.reports).toEqual([{ id: "cmd-1", error: undefined }]);
    expect(d.typed[0]).toContain("CODECAST_NO_MEMORY=1");
    expect(d.typed[0]).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
  });
});

