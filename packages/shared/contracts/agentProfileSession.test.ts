import { describe, expect, test } from "bun:test";
import { sessionAgentProfile, sessionProfileFor, sessionProfileIdOf, sessionProfileModelOf } from "./agentProfileSession";

const device = {
  claude_profiles: { profiles: [{ id: "go", models: [{ id: "kimi-k3", name: "Kimi K3" }] }] },
  claude_profile_looks: { go: { name: "OpenCode Go", icon: "kimi" as const, color: "violet" as const } },
  codex_profiles: {
    can_launch: true,
    profiles: [{ id: "work", models: [{ id: "gpt-5-work", name: "GPT Work" }, { id: "same", name: "same" }, { id: "bare" }] }],
  },
  opencode_profiles: {
    can_launch: true,
    profiles: [{ id: "go", models: [{ id: "opencode-go/kimi-k3" }, { id: "opencode-go/glm-5", name: "GLM 5" }] }],
  },
  agent_profile_looks: {
    codex: { work: { name: "Work", icon: "zap" as const, color: "green" as const } },
    opencode: { go: { name: "Go plan", icon: "kimi" as const, color: "violet" as const } },
  },
};

describe("sessionProfileIdOf", () => {
  test("reads the field of the row's own agent", () => {
    expect(sessionProfileIdOf({ agent_type: "codex", codex_profile: "work" })).toBe("work");
    expect(sessionProfileIdOf({ agent_type: "claude_code", claude_profile: "go" })).toBe("go");
    expect(sessionProfileIdOf({ claude_profile: "go" })).toBe("go");
    expect(sessionProfileIdOf({ agent_type: "opencode", opencode_profile: "go" })).toBe("go");
  });

  test("another agent's field, a cleared one or an agent with no profiles is none", () => {
    expect(sessionProfileIdOf({ agent_type: "codex", claude_profile: "go" })).toBeNull();
    expect(sessionProfileIdOf({ agent_type: "claude_code", codex_profile: "work" })).toBeNull();
    expect(sessionProfileIdOf({ agent_type: "codex", codex_profile: null })).toBeNull();
    expect(sessionProfileIdOf({ agent_type: "gemini", codex_profile: "work" })).toBeNull();
    expect(sessionProfileIdOf({ agent_type: "opencode", codex_profile: "work", claude_profile: "go" })).toBeNull();
    expect(sessionProfileIdOf({ agent_type: "codex", opencode_profile: "go" })).toBeNull();
    expect(sessionProfileIdOf({ agent_type: "opencode", opencode_profile: null })).toBeNull();
    expect(sessionProfileIdOf(undefined)).toBeNull();
  });
});

describe("sessionProfileModelOf", () => {
  test("the profile's pick, else the row's model", () => {
    expect(sessionProfileModelOf({ agent_type: "codex", codex_profile_model: "gpt-5-work", model: "x" })).toBe("gpt-5-work");
    expect(sessionProfileModelOf({ agent_type: "codex", model: "x" })).toBe("x");
    expect(sessionProfileModelOf({ agent_type: "codex" })).toBeNull();
    expect(sessionProfileModelOf({ agent_type: "opencode", opencode_profile_model: "opencode-go/kimi-k3", codex_profile_model: "other" })).toBe("opencode-go/kimi-k3");
  });
});

describe("sessionAgentProfile", () => {
  test("a codex profile wears the look the person gave it, with its model's display name", () => {
    expect(sessionAgentProfile(device, "codex", "work", "gpt-5-work")).toEqual({ id: "work", name: "Work", icon: "zap", color: "green", modelId: "gpt-5-work", modelName: "GPT Work" });
  });

  test("a name equal to the id, none, or an unlisted model gives no display name", () => {
    expect(sessionAgentProfile(device, "codex", "work", "same")?.modelName).toBeNull();
    expect(sessionAgentProfile(device, "codex", "work", "bare")?.modelName).toBeNull();
    expect(sessionAgentProfile(device, "codex", "work", "unlisted")).toMatchObject({ modelId: "unlisted", modelName: null });
    expect(sessionAgentProfile(device, "codex", "work")).toMatchObject({ modelId: null, modelName: null });
  });

  test("a machine the roster lacks, or a profile it no longer reports, still names the profile", () => {
    expect(sessionAgentProfile(undefined, "codex", "work", "m")).toEqual({ id: "work", name: "work", icon: "plug", color: null, modelId: "m", modelName: null });
    expect(sessionAgentProfile(device, "codex", "gone")).toMatchObject({ name: "gone", icon: "plug", color: null });
    expect(sessionAgentProfile(device, "codex", null)).toBeNull();
  });

  test("a profile id named like an Object member reads no inherited look", () => {
    expect(sessionAgentProfile(device, "codex", "constructor")).toMatchObject({ name: "constructor", icon: "plug", color: null });
  });

  test("looks of one agent never dress another's profile of the same id", () => {
    expect(sessionAgentProfile({ agent_profile_looks: { codex: { work: { icon: "zap" as const } } } }, "opencode", "work")).toMatchObject({ icon: "plug" });
  });
});

describe("sessionProfileFor", () => {
  test("a codex session resolves from the codex fields and the shared looks", () => {
    expect(sessionProfileFor(device, { agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-5-work" })).toMatchObject({ name: "Work", icon: "zap", modelName: "GPT Work" });
  });

  test("a claude session still resolves from claude's own looks", () => {
    expect(sessionProfileFor(device, { agent_type: "claude_code", claude_profile: "go", claude_profile_model: "kimi-k3" })).toMatchObject({ name: "OpenCode Go", icon: "kimi", modelName: "Kimi K3" });
  });

  test("an opencode session resolves from the opencode fields and its own looks, with no display name when the inventory lists none", () => {
    expect(sessionProfileFor(device, { agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "opencode-go/kimi-k3" })).toEqual({ id: "go", name: "Go plan", icon: "kimi", color: "violet", modelId: "opencode-go/kimi-k3", modelName: null });
    expect(sessionProfileFor(device, { agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "opencode-go/glm-5" })).toMatchObject({ modelName: "GLM 5" });
  });

  test("the codex looks never dress an opencode profile of the same id", () => {
    const shared = { opencode_profiles: device.opencode_profiles, agent_profile_looks: { codex: { go: { icon: "zap" as const } } } };
    expect(sessionProfileFor(shared, { agent_type: "opencode", opencode_profile: "go" })).toMatchObject({ icon: "plug" });
  });

  test("a session with no profile has nothing to show", () => {
    expect(sessionProfileFor(device, { agent_type: "codex", model: "gpt-5" })).toBeNull();
  });
});
