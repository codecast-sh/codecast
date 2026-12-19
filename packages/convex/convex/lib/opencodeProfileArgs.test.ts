import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { claudeProfileResumeArgs } from "./claudeProfileArgs";
import { codexProfileResumeArgs } from "../codexProfileLaunch";
import { opencodeProfileResumeArgs } from "../opencodeProfileLaunch";

// An OpenCode profile is the owner's machine-local setup, like a Claude or Codex
// one: the owner's daemon is told the id (or an explicit none), anyone else's nothing.
const conv = (over: Record<string, unknown> = {}) => ({ user_id: "owner", agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "opencode-go/kimi-k2.6", ...over }) as any;

describe("opencodeProfileResumeArgs", () => {
  test("the owner's own daemon is told the profile and its model", () => {
    expect(opencodeProfileResumeArgs(conv(), "owner" as any)).toEqual({ opencode_profile: "go", opencode_profile_model: "opencode-go/kimi-k2.6" });
  });

  test("the owner's daemon is told none when the session has none", () => {
    expect(opencodeProfileResumeArgs(conv({ opencode_profile: undefined, opencode_profile_model: undefined }), "owner" as any)).toEqual({ opencode_profile: null });
  });

  test("a model with no profile is never carried", () => {
    expect(opencodeProfileResumeArgs(conv({ opencode_profile: undefined }), "owner" as any)).toEqual({ opencode_profile: null });
  });

  test("another user's daemon is told nothing of the owner's profile", () => {
    expect(opencodeProfileResumeArgs(conv(), "teammate" as any)).toEqual({});
  });

  test("a session that is not OpenCode carries nothing, byte for byte what it carried before", () => {
    for (const agent_type of ["claude_code", "codex", undefined, "cursor", "codecast"]) {
      expect(opencodeProfileResumeArgs(conv({ agent_type }), "owner" as any)).toEqual({});
    }
    expect(JSON.stringify(opencodeProfileResumeArgs(conv({ agent_type: "claude_code" }), "owner" as any))).toBe("{}");
  });
});

describe("the resume call sites", () => {
  // Each place that builds a resume_session spreads every agent's profile args,
  // so an OpenCode session carries its profile and a Claude one carries none of it.
  test.each(["../devices.ts", "../sessionLaunch.ts", "../daemonCommandUtils.ts"])("%s spreads the OpenCode args beside the Claude ones", (file) => {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    const claude = (src.match(/\.\.\.claudeProfileResumeArgs\(/g) ?? []).length;
    expect((src.match(/\.\.\.opencodeProfileResumeArgs\(/g) ?? []).length).toBe(claude);
    expect((src.match(/\.\.\.codexProfileResumeArgs\(/g) ?? []).length).toBe(claude);
  });

  test("another agent's session carries no OpenCode field, and an OpenCode session none of theirs", () => {
    expect(claudeProfileResumeArgs(conv({ agent_type: "claude_code", claude_profile: "claude-go" }), "owner" as any)).not.toHaveProperty("opencode_profile");
    expect(opencodeProfileResumeArgs(conv({ agent_type: "claude_code", claude_profile: "claude-go" }), "owner" as any)).toEqual({});
    expect(claudeProfileResumeArgs(conv(), "owner" as any)).toEqual({});
    expect(codexProfileResumeArgs(conv(), "owner" as any)).toEqual({});
    expect(codexProfileResumeArgs(conv({ agent_type: "codex", codex_profile: "w" }), "owner" as any)).not.toHaveProperty("opencode_profile");
  });
});
