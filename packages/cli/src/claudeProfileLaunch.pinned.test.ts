// A trigger's pinned profile is its owner's. When this machine does not have it, the error every caller passes on (a message to
// a dead session, a resume, a transcript write, the backend switch) and what is written on the session name no profile, whether
// or not the caller had read the row. A person's own profile session still names it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FIXED_PROFILE_GONE, ClaudeProfileUnavailableError, claudeProfileLaunchFor, claudeProfileProblem, claudeProfileProjectsDir, claudeProfileRefused, resolveClaudeProfile, type ClaudeProfileRow } from "./claudeProfileLaunch.js";
import { resetClaudeConfigDirsCache } from "./claudeConfigDirs.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";

let codecast: IsolatedCodecastDir;
let home: string;
const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
beforeEach(() => {
  codecast = isolateCodecastDir("pinned-profile-");
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-profile-home-"));
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  resetClaudeConfigDirsCache();
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
  resetClaudeConfigDirsCache();
  fs.rmSync(home, { recursive: true, force: true });
  codecast.restore();
});

/** A server whose row for the conversation is `row`, or whose read fails; it records what is written on the session. */
function server(row: ClaudeProfileRow | "unreadable") {
  const sent: string[] = [];
  return {
    sent,
    getProjectInfo: async () => { if (row === "unreadable") throw new Error("down"); return row; },
    setSessionError: async (_id: string, error?: string) => { sent.push(error ?? ""); },
    pinForResume: async () => ({ cc_account: null }),
  };
}
const PINNED = { claude_profile: "claude-go", cc_pin_fixed: true };

describe("a trigger's pinned profile the machine does not have", () => {
  test("a message to a dead session, a resume check and a transcript write say so without the id, and write the same on the session", async () => {
    const svc = server(PINNED);
    await expect(resolveClaudeProfile(svc, "c1")).rejects.toThrow(FIXED_PROFILE_GONE);
    expect(await claudeProfileProblem(svc, "c1")).toBe(FIXED_PROFILE_GONE);
    await expect(claudeProfileProjectsDir(svc, "c1")).rejects.toThrow(FIXED_PROFILE_GONE);
    await expect(claudeProfileLaunchFor(svc, "c1")).rejects.toBeInstanceOf(ClaudeProfileUnavailableError);
    expect(svc.sent).toEqual(Array(4).fill(FIXED_PROFILE_GONE));
    expect(JSON.stringify(svc.sent)).not.toContain("claude-go");
  });

  test("the start names the profile and the row cannot be read: it is taken as fixed, so the id stays out", async () => {
    const svc = server("unreadable");
    const err = await claudeProfileLaunchFor(svc, "c1", { id: "claude-go" }).catch((e: Error) => e);
    expect((err as Error).message).toBe(FIXED_PROFILE_GONE);
    expect(svc.sent).toEqual([FIXED_PROFILE_GONE]);
  });

  test("the log of a refused resume keeps the id, which is for this machine", async () => {
    const err = await resolveClaudeProfile(server(PINNED), "c1").catch((e: Error) => e);
    const lines: string[] = [];
    claudeProfileRefused(err, (line) => lines.push(line));
    expect(lines).toEqual([`Not resuming: ${FIXED_PROFILE_GONE} (profile "claude-go")`]);
  });

  test("a person's own profile session still names it, from the row the caller read or the one it did not", async () => {
    const own = server({ claude_profile: "claude-go" });
    expect(await claudeProfileProblem(own, "c1")).toContain('"claude-go"');
    await expect(claudeProfileLaunchFor(own, "c1", undefined, { claude_profile: "claude-go" })).rejects.toThrow('"claude-go"');
    expect(own.sent.every((line) => line.includes('"claude-go"'))).toBe(true);
  });
});
