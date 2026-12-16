import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { claudeProfileResumeArgs } from "./claudeProfileArgs";

// The provider profile is the owner's machine-local setup: getProjectInfo and
// the team projection hand it to the owner only, so a resume that runs on
// someone else's daemon carries nothing and that daemon reads "no profile".
const conv = (over: Record<string, unknown> = {}) => ({ user_id: "owner", agent_type: "claude_code", claude_profile: "claude-go", claude_profile_model: "glm-5.4", ...over }) as any;

describe("claudeProfileResumeArgs", () => {
  test("the owner's own daemon is told the profile and its model", () => {
    expect(claudeProfileResumeArgs(conv(), "owner" as any)).toEqual({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
  });

  test("the owner's daemon is told none when the session has none", () => {
    expect(claudeProfileResumeArgs(conv({ claude_profile: undefined, claude_profile_model: undefined }), "owner" as any)).toEqual({ claude_profile: null });
  });

  test("another user's daemon is told nothing of the owner's profile", () => {
    expect(claudeProfileResumeArgs(conv(), "teammate" as any)).toEqual({});
  });

  test("a session that is not Claude carries nothing", () => {
    expect(claudeProfileResumeArgs(conv({ agent_type: "codex" }), "owner" as any)).toEqual({});
  });

  test("a cross-user move carries the profile to the runner it makes the owner", () => {
    const moved = { ...conv(), ...{ user_id: "teammate" } };
    expect(claudeProfileResumeArgs(moved, "teammate" as any)).toEqual({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    const src = readFileSync(new URL("../devices.ts", import.meta.url), "utf8");
    expect(src).toContain("...claudeProfileResumeArgs({ ...conv, ...patch }, runnerId),");
  });
});
