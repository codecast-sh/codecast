import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { claudeProfileResumeArgs } from "./claudeProfileArgs";
import { codexProfileResumeArgs } from "../codexProfileLaunch";

// A Codex profile is the owner's machine-local setup, like a Claude one: the
// owner's daemon is told the id (or an explicit none), anyone else's nothing.
const conv = (over: Record<string, unknown> = {}) => ({ user_id: "owner", agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-5.5-codex", ...over }) as any;

describe("codexProfileResumeArgs", () => {
  test("the owner's own daemon is told the profile and its model", () => {
    expect(codexProfileResumeArgs(conv(), "owner" as any)).toEqual({ codex_profile: "work", codex_profile_model: "gpt-5.5-codex" });
  });

  test("the owner's daemon is told none when the session has none", () => {
    expect(codexProfileResumeArgs(conv({ codex_profile: undefined, codex_profile_model: undefined }), "owner" as any)).toEqual({ codex_profile: null });
  });

  test("another user's daemon is told nothing of the owner's profile", () => {
    expect(codexProfileResumeArgs(conv(), "teammate" as any)).toEqual({});
  });

  test("a session that is not Codex carries nothing", () => {
    expect(codexProfileResumeArgs(conv({ agent_type: "claude_code" }), "owner" as any)).toEqual({});
  });
});

describe("the resume call sites", () => {
  // Each place that builds a resume_session spreads both agents' profile args,
  // so a Codex session carries its profile and a Claude one carries none of it.
  test.each(["../devices.ts", "../sessionLaunch.ts", "../daemonCommandUtils.ts"])("%s spreads the Codex args beside the Claude ones", (file) => {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    expect((src.match(/\.\.\.claudeProfileResumeArgs\(/g) ?? []).length).toBe((src.match(/\.\.\.codexProfileResumeArgs\(/g) ?? []).length);
  });

  test("a Claude session carries no Codex field, and a Codex session no Claude one", () => {
    expect(claudeProfileResumeArgs(conv({ agent_type: "claude_code", claude_profile: "claude-go" }), "owner" as any)).not.toHaveProperty("codex_profile");
    expect(codexProfileResumeArgs(conv({ agent_type: "claude_code", claude_profile: "claude-go" }), "owner" as any)).toEqual({});
    expect(claudeProfileResumeArgs(conv(), "owner" as any)).toEqual({});
  });
});
