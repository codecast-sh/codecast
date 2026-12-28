// A take checks the session's claude profile before it kills the tmux copy.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeProfileLookupError, type ClaudeProfileServer } from "./claudeProfileLaunch.js";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs.js";
import { refuseUnlaunchableProfile } from "./herdTakeProfile.js";
import { takeSessionIntoHerdr, type HerdTakeDeps, type HerdTakeRequest } from "./herdTake.js";

const SID = "11111111-2222-3333-4444-555555555555";
const req: HerdTakeRequest = { sessionId: SID, socketPath: "/tmp/herdr.sock", workspaceId: "w1" };
const MESSAGE = 'Claude provider profile "claude-go" is not on this machine. Restore it, or start a new session.';

const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
let home: string;

function addProfile(name: string): void {
  const dir = path.join(home, `.${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude.json"), "{}");
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://sentinel.invalid/v1", ANTHROPIC_AUTH_TOKEN: "sentinel" } }));
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "herd-take-profile-"));
  process.env.HOME = home;
  process.env.CODECAST_DIR = path.join(home, ".codecast");
  delete process.env.CLAUDE_CONFIG_DIR;
  resetClaudeConfigDirsCache();
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetClaudeConfigDirsCache();
});

const serverWith = (row: { claude_profile?: string } | null): ClaudeProfileServer => ({ getProjectInfo: async () => row });
const unreachable: ClaudeProfileServer = { getProjectInfo: async () => { throw new Error("offline"); } };

/** A take whose prepareLaunch is the profile check, and whose kill is watched. */
function take(server: ClaudeProfileServer, busy: HerdTakeDeps["busy"] = () => null) {
  const calls: string[] = [];
  const deps: HerdTakeDeps = {
    agentType: () => "claude",
    liveTarget: async () => ({ tmuxTarget: calls.includes("kill") ? null : "cc-claude-abc:0.0", proc: null }),
    busy,
    preflight: (sessionId) => refuseUnlaunchableProfile(server, sessionId === SID ? "conv1" : undefined),
    deliveryInFlight: () => false,
    wait: async () => { calls.push("wait"); },
    killRefusal: async () => null,
    prepareLaunch: async () => {
      await refuseUnlaunchableProfile(server, "conv1");
      calls.push("prepare");
      return { cwd: "/work", label: "My title" };
    },
    kill: async () => { calls.push("kill"); },
    buildLine: async () => { calls.push("build"); return { line: "claude --resume x" }; },
    launch: async () => { calls.push("launch"); return "w1:p9"; },
    closePane: async () => {},
    agentUp: async () => true,
  };
  return { calls, run: () => takeSessionIntoHerdr(req, deps, () => {}, new AbortController().signal) };
}

describe("a take checks the claude profile before the kill", () => {
  test("a profile that is not on this machine refuses the take and leaves the tmux copy running", async () => {
    const t = take(serverWith({ claude_profile: "claude-go" }));
    await expect(t.run()).rejects.toThrow(MESSAGE);
    expect(t.calls).toEqual([]);
  });

  test("a profile lookup that fails with no memory of the session refuses the take and leaves the tmux copy running", async () => {
    const t = take(unreachable);
    await expect(t.run()).rejects.toBeInstanceOf(ClaudeProfileLookupError);
    expect(t.calls).toEqual([]);
  });

  test("a busy agent is not waited on when its profile is already refused", async () => {
    const busy = [{ kind: "turn", detail: "the turn to finish" }];
    const t = take(serverWith({ claude_profile: "claude-go" }), () => busy.shift() ?? null);
    await expect(t.run()).rejects.toThrow(MESSAGE);
    expect(t.calls).toEqual([]);
  });

  test("a profile that is here goes ahead as before", async () => {
    addProfile("claude-go");
    const t = take(serverWith({ claude_profile: "claude-go" }));
    expect(await t.run()).toEqual({ ok: true, paneId: "w1:p9", label: "My title" });
    expect(t.calls).toEqual(["prepare", "kill", "build", "launch"]);
  });

  test("a session with no profile goes ahead as before", async () => {
    const t = take(serverWith(null));
    expect((await t.run()).ok).toBe(true);
    expect(t.calls).toEqual(["prepare", "kill", "build", "launch"]);
  });

  test("a session that gained a profile since the last launch is checked against the server row, not the cached none", async () => {
    // A row with no profile: the first take records "none" in the memo.
    let row: { claude_profile?: string } | null = {};
    const reads: string[] = [];
    const server: ClaudeProfileServer = { getProjectInfo: async (id) => { reads.push(id); return row; } };
    expect((await take(server).run()).ok).toBe(true);
    const firstReads = reads.length;
    row = { claude_profile: "claude-go" };
    const second = take(server);
    await expect(second.run()).rejects.toThrow(MESSAGE);
    expect(second.calls).toEqual([]);
    // The preflight asks the server for the profile, and once more for whose it is when it is not here (the error names no
    // profile a trigger pinned). The cached none never answers it.
    expect(reads.length).toBe(firstReads + 2);
  });

  test("the check writes no launch env file", async () => {
    addProfile("claude-go");
    await refuseUnlaunchableProfile(serverWith({ claude_profile: "claude-go" }), "conv1");
    expect(fs.readdirSync(path.join(home, ".codecast")).filter((f) => f.startsWith("claude-profile-claude-go"))).toEqual([]);
  });
});

describe("the daemon's take runs the check", () => {
  test("prepareLaunch checks the profile of the session's conversation", () => {
    const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    const prepare = source.slice(source.indexOf("    prepareLaunch: async (sessionId) => {"), source.indexOf("    kill: async (tmuxSession, sessionId) => {"));
    expect(prepare).toContain("await refuseUnlaunchableProfile(syncServiceRef, readConversationCache()[sessionId]);");
    expect(source).toContain("preflight: (sessionId) => refuseUnlaunchableProfile(syncServiceRef, readConversationCache()[sessionId]),");
  });
});
