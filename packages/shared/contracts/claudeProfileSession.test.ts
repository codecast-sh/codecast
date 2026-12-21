import { describe, expect, test } from "bun:test";
import { CLAUDE_PROFILE_ICONS, KIMI_MARK_PATH, applyClaudeProfileLookChange } from "./claudeProfileLook";
import { sessionClaudeProfile } from "./claudeProfileSession";

const device = {
  claude_profiles: { profiles: [{ id: "go", models: [{ id: "kimi-k3", name: "Kimi K3", aliases: [] }, { id: "plain", name: "plain", aliases: [] }, { id: "bare", aliases: [] }] }] },
  claude_profile_looks: { go: { name: "OpenCode Go", icon: "kimi" as const, color: "violet" as const } },
};

describe("sessionClaudeProfile", () => {
  test("a session with no profile has nothing to show", () => {
    expect(sessionClaudeProfile(device, undefined, "kimi-k3")).toBeNull();
    expect(sessionClaudeProfile(device, null)).toBeNull();
    expect(sessionClaudeProfile(device, "")).toBeNull();
  });

  test("the look comes from the machine's stored look, the model name from its list", () => {
    expect(sessionClaudeProfile(device, "go", "kimi-k3")).toEqual({ id: "go", name: "OpenCode Go", icon: "kimi", color: "violet", modelId: "kimi-k3", modelName: "Kimi K3" });
  });

  test("a model with no distinct display name has none", () => {
    expect(sessionClaudeProfile(device, "go", "plain")?.modelName).toBeNull();
    expect(sessionClaudeProfile(device, "go", "bare")?.modelName).toBeNull();
    expect(sessionClaudeProfile(device, "go", "unlisted")).toMatchObject({ modelId: "unlisted", modelName: null });
    expect(sessionClaudeProfile(device, "go")).toMatchObject({ modelId: null, modelName: null });
  });

  test("an unknown machine or profile falls back to the defaults", () => {
    expect(sessionClaudeProfile(undefined, "go", "kimi-k3")).toEqual({ id: "go", name: "go", icon: "plug", color: null, modelId: "kimi-k3", modelName: null });
    expect(sessionClaudeProfile(device, "gone")).toMatchObject({ name: "gone", icon: "plug", color: null });
  });
});

describe("the kimi icon", () => {
  test("is a valid icon key the server accepts", () => {
    expect(CLAUDE_PROFILE_ICONS).toContain("kimi");
    expect(applyClaudeProfileLookChange(undefined, { icon: "kimi" })).toEqual({ icon: "kimi" });
  });

  test("has a closed path to draw", () => {
    expect(KIMI_MARK_PATH.startsWith("M")).toBe(true);
    expect(KIMI_MARK_PATH.endsWith("z")).toBe(true);
  });
});
