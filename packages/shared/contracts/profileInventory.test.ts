import { describe, expect, test } from "bun:test";
import { isCodexProfileId, MAX_CODEX_MODELS_PER_PROFILE, MAX_CODEX_PROFILES, normalizeCodexProfileInventory } from "./codexProfile";
import { isClaudeProviderModelId, isClaudeProviderModelName } from "./modelOptions";
import { normalizeProfileInventory } from "./profileInventory";

const rules = { maxProfiles: 2, maxModels: 3, isId: (id: string) => /^[a-z]+$/.test(id), isModelId: isClaudeProviderModelId, isModelName: isClaudeProviderModelName };
const models = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `p/m${i}` }));

describe("normalizeProfileInventory", () => {
  test("keeps a good report and reads the flags", () => {
    const report = { collected_at: 7, can_launch: true, live_profile: true, profiles: [{ id: "a", models: [{ id: "p/m", name: "M" }, { id: "p/n" }] }] };
    expect(normalizeProfileInventory(report, rules)).toEqual(report);
  });

  test("caps profiles and models per profile with the caller's numbers", () => {
    const kept = normalizeProfileInventory({ profiles: ["a", "b", "c"].map((id) => ({ id, models: models(9) })) }, rules)!;
    expect(kept.profiles.map((p) => p.id)).toEqual(["a", "b"]);
    expect(kept.profiles[0].models).toHaveLength(3);
  });

  test("a total cap, when the agent has one, spans the profiles", () => {
    const kept = normalizeProfileInventory({ profiles: ["a", "b", "c"].map((id) => ({ id, models: models(3) })) }, { ...rules, maxProfiles: 3, maxModelsTotal: 5 })!;
    expect(kept.profiles.map((p) => p.models.length)).toEqual([3, 2, 0]);
  });

  test("drops an id the agent's rule refuses, a repeat, and a model that is not drawable", () => {
    const kept = normalizeProfileInventory({ profiles: [{ id: "A1", models: [] }, { id: "a", models: [{ id: "p/m" }, { id: "p/m" }, { id: "bad model" }, { id: "p/n", name: "https://x.invalid" }] }, { id: "a", models: [] }] }, rules)!;
    expect(kept.profiles).toEqual([{ id: "a", models: [{ id: "p/m" }, { id: "p/n" }] }]);
  });

  test("a model id and name pass the agent's own rule, not a fixed one", () => {
    const own = { ...rules, isModelId: (id: string) => id.startsWith("ok-"), isModelName: (name: string) => name.length < 4 };
    const kept = normalizeProfileInventory({ profiles: [{ id: "a", models: [{ id: "ok-1", name: "short" }, { id: "p/m" }, { id: "ok-2", name: "m" }] }] }, own)!;
    expect(kept.profiles[0].models).toEqual([{ id: "ok-1" }, { id: "ok-2", name: "m" }]);
  });

  test("returns null without a profile list and ignores keys it does not know", () => {
    for (const raw of [undefined, null, "x", 7, [], {}, { profiles: "a" }]) expect(normalizeProfileInventory(raw, rules)).toBeNull();
    const kept = normalizeProfileInventory({ collected_at: -1, path: "/home/x", profiles: [{ id: "a", home: "/h", models: [] }] }, rules)!;
    expect(Object.keys(kept).sort()).toEqual(["collected_at", "profiles"]);
    expect(kept.collected_at).toBeGreaterThan(0);
    expect(kept.profiles).toEqual([{ id: "a", models: [] }]);
  });
});

describe("normalizeCodexProfileInventory", () => {
  test("applies the Codex id rule and caps, with no total cap", () => {
    expect([MAX_CODEX_PROFILES, MAX_CODEX_MODELS_PER_PROFILE]).toEqual([16, 64]);
    expect(isCodexProfileId("Work")).toBe(true);
    const kept = normalizeCodexProfileInventory({ profiles: Array.from({ length: 20 }, (_, i) => ({ id: `w${i}`, models: models(80) })) })!;
    expect(kept.profiles).toHaveLength(MAX_CODEX_PROFILES);
    expect(kept.profiles.every((p) => p.models.length === MAX_CODEX_MODELS_PER_PROFILE)).toBe(true);
    expect(normalizeCodexProfileInventory({ profiles: [{ id: "../x", models: [] }] })!.profiles).toEqual([]);
  });
});
