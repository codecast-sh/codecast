import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_CONFIG } from "./agentClients";
import { featuredModelsFor, launchRailOptions, liveRailOptions } from "./modelRail";
import {
  MAX_MODEL_PREFERENCE_IDS,
  applyModelPreference,
  moveModelInOrder,
  stepModelInOrder,
  toggleModelHidden,
  toggleModelStar,
  validateClientModelPreference,
} from "./modelPreferences";

const keys = (rows: { key: string }[]) => rows.map((r) => r.key);
const M = (...ks: string[]) => ks.map((key) => ({ key }));

describe("applyModelPreference", () => {
  it("leaves a list alone without a preference", () => {
    expect(keys(applyModelPreference(M("default", "a", "b"), undefined).listed)).toEqual(["default", "a", "b"]);
  });

  it("lists starred models first, then the person's order, then catalog order", () => {
    const pref = { starred: ["c", "b"], order: ["b", "d", "c"] };
    // starred: c and b sorted by order (b, c); the rest: d by order, a and e by catalog.
    expect(keys(applyModelPreference(M("default", "a", "b", "c", "d", "e"), pref).listed)).toEqual(["default", "b", "c", "d", "a", "e"]);
  });

  it("puts a model that appears later after everything the person arranged, in catalog order", () => {
    const pref = { starred: ["b"], order: ["c", "a"] };
    expect(keys(applyModelPreference(M("default", "a", "b", "c", "new1", "new2"), pref).listed)).toEqual(["default", "b", "c", "a", "new1", "new2"]);
  });

  it("keeps a preference for a model that left the list and shows nothing for it", () => {
    const pref = { starred: ["gone"], hidden: ["gone2"], order: ["gone", "b", "a"] };
    const { listed, hidden } = applyModelPreference(M("default", "a", "b"), pref);
    expect(keys(listed)).toEqual(["default", "b", "a"]);
    expect(hidden).toEqual([]);
    // The preference object is never rewritten by reading it.
    expect(pref.starred).toEqual(["gone"]);
  });

  it("moves hidden models out of the list and returns them", () => {
    const { listed, hidden } = applyModelPreference(M("default", "a", "b", "c"), { hidden: ["b"] });
    expect(keys(listed)).toEqual(["default", "a", "c"]);
    expect(keys(hidden)).toEqual(["b"]);
  });

  it("keeps a hidden model listed when it is one of `keep` (the session's model, the pinned default)", () => {
    const { listed, hidden } = applyModelPreference(M("default", "a", "b"), { hidden: ["a", "b"] }, ["b"]);
    expect(keys(listed)).toEqual(["default", "b"]);
    expect(keys(hidden)).toEqual(["a"]);
  });

  it("never hides or moves the default row, and hiding every model leaves it", () => {
    const { listed, hidden } = applyModelPreference(M("default", "a", "b"), { hidden: ["default", "a", "b"], order: ["b"], starred: [] });
    expect(keys(listed)).toEqual(["default"]);
    expect(keys(hidden)).toEqual(["a", "b"]);
  });

  it("does not mutate its input", () => {
    const models = M("default", "a", "b");
    applyModelPreference(models, { starred: ["b"] });
    expect(keys(models)).toEqual(["default", "a", "b"]);
  });
});

describe("the rails and the featured head apply the same rule", () => {
  const claude = AGENT_MODEL_CONFIG.claude;
  const pref = { starred: ["haiku"], hidden: ["fable"] };

  it("launchRailOptions and liveRailOptions both go through applyModelPreference", () => {
    const expected = applyModelPreference(claude.models, pref, ["opus"]);
    for (const rail of [launchRailOptions(claude, pref, ["opus"]), liveRailOptions(claude, pref, ["opus"])]) {
      expect(keys(rail.models)).toEqual(keys(expected.listed));
      expect(keys(rail.hidden)).toEqual(["fable"]);
    }
    expect(keys(launchRailOptions(claude, pref).models)).toEqual(["default", "haiku", "opus", "sonnet"]);
  });

  it("a hidden model a session is on stays in that session's rail", () => {
    expect(keys(liveRailOptions(claude, pref, ["fable"]).models)).toContain("fable");
    expect(keys(liveRailOptions(claude, pref).models)).not.toContain("fable");
  });

  it("without a preference both rails are the catalog's own", () => {
    expect(keys(launchRailOptions(claude).models)).toEqual(keys(claude.models));
    expect(launchRailOptions(claude).hidden).toEqual([]);
    expect(launchRailOptions(claude).efforts[0]).toBe("default");
    expect(liveRailOptions(claude).efforts).toEqual([...claude.efforts]);
  });

  const inventory = ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5", "openai/gpt-5", "openrouter/anthropic/claude-sonnet-5", "mistral/mistral-large"];

  it("featuredModelsFor drops a hidden model and keeps a hidden one it is told to keep", () => {
    const base = keys(featuredModelsFor("opencode", inventory));
    expect(base).toContain("anthropic/claude-sonnet-5");
    expect(keys(featuredModelsFor("opencode", inventory, { hidden: ["anthropic/claude-sonnet-5"] }))).not.toContain("anthropic/claude-sonnet-5");
    expect(keys(featuredModelsFor("opencode", inventory, { hidden: ["anthropic/claude-sonnet-5"] }, ["anthropic/claude-sonnet-5"]))).toContain("anthropic/claude-sonnet-5");
  });

  it("featuredModelsFor adds a starred inventory model to the head, first, and ignores one the inventory lacks", () => {
    const head = keys(featuredModelsFor("opencode", inventory, { starred: ["mistral/mistral-large", "ghost/model"] }));
    expect(head[0]).toBe("mistral/mistral-large");
    expect(head).not.toContain("ghost/model");
  });

  it("the same model id under two providers is two models", () => {
    const head = keys(featuredModelsFor("opencode", inventory, { starred: ["openrouter/anthropic/claude-sonnet-5"], hidden: ["anthropic/claude-sonnet-5"] }));
    expect(head).toContain("openrouter/anthropic/claude-sonnet-5");
    expect(head).not.toContain("anthropic/claude-sonnet-5");
  });

  it("a static client's head is empty", () => {
    expect(featuredModelsFor("claude_code", inventory, { starred: ["opus"] })).toEqual([]);
  });
});

describe("validateClientModelPreference", () => {
  it("accepts a well-formed preference and drops an empty one", () => {
    expect(validateClientModelPreference({ starred: ["opus"], hidden: ["openai/gpt-5"], order: ["opus", "sonnet"] })).toEqual({ starred: ["opus"], hidden: ["openai/gpt-5"], order: ["opus", "sonnet"] });
    expect(validateClientModelPreference({ starred: [], hidden: [] })).toBeUndefined();
    expect(validateClientModelPreference(null)).toBeUndefined();
  });

  it("refuses a list over the bound, a long id, a bad charset, a URL, the default row and repeats", () => {
    const ids = Array.from({ length: MAX_MODEL_PREFERENCE_IDS + 1 }, (_, i) => `m${i}`);
    expect(() => validateClientModelPreference({ order: ids })).toThrow(/more than/);
    expect(validateClientModelPreference({ order: ids.slice(0, MAX_MODEL_PREFERENCE_IDS) })?.order?.length).toBe(MAX_MODEL_PREFERENCE_IDS);
    expect(() => validateClientModelPreference({ starred: ["a".repeat(121)] })).toThrow(/no model key/);
    expect(() => validateClientModelPreference({ starred: ["a b"] })).toThrow(/no model key/);
    expect(() => validateClientModelPreference({ starred: ["x;rm"] })).toThrow(/no model key/);
    expect(() => validateClientModelPreference({ starred: ["https:" + "//host/m"] })).toThrow(/no model key/);
    expect(() => validateClientModelPreference({ starred: ["a/../b"] })).toThrow(/no model key/);
    expect(() => validateClientModelPreference({ starred: ["a/b@2025:free"] })).not.toThrow();
    expect(() => validateClientModelPreference({ hidden: ["default"] })).toThrow(/no model key/);
    expect(() => validateClientModelPreference({ order: ["a", "a"] })).toThrow(/repeats/);
    expect(() => validateClientModelPreference({ order: [1] })).toThrow(/no model key/);
  });

  it("refuses a model both starred and hidden, an unknown field and a non-object", () => {
    expect(() => validateClientModelPreference({ starred: ["a"], hidden: ["a"] })).toThrow(/both/);
    expect(() => validateClientModelPreference({ favorites: ["a"] })).toThrow(/Unknown/);
    expect(() => validateClientModelPreference(["a"])).toThrow(/object/);
    expect(() => validateClientModelPreference({ starred: "a" })).toThrow(/list/);
  });
});

describe("editing a preference", () => {
  it("starring shows a hidden model, hiding drops its star, and each toggles back to nothing", () => {
    const starred = toggleModelStar({ hidden: ["a"] }, "a");
    expect(starred).toEqual({ starred: ["a"] });
    expect(toggleModelHidden(starred, "a")).toEqual({ hidden: ["a"] });
    expect(toggleModelStar(toggleModelStar(undefined, "a"), "a")).toBeUndefined();
  });

  it("refuses the default row and a full list", () => {
    expect(toggleModelStar(undefined, "default")).toBeUndefined();
    const full = { starred: Array.from({ length: MAX_MODEL_PREFERENCE_IDS }, (_, i) => `m${i}`) };
    expect(toggleModelStar(full, "extra")).toBe(full);
  });

  it("moves a model before another and keeps the order of keys that are not shown", () => {
    const moved = moveModelInOrder({ order: ["x", "a", "b"] }, ["a", "b", "c"], "c", "a");
    expect(moved?.order).toEqual(["c", "a", "b", "x"]);
    expect(moveModelInOrder(undefined, ["a", "b", "c"], "a", null)?.order).toEqual(["b", "c", "a"]);
  });

  it("does nothing when a move changes nothing", () => {
    const pref = { order: ["a", "b"] };
    expect(moveModelInOrder(pref, ["a", "b"], "a", "b")).toBe(pref);
    expect(moveModelInOrder(pref, ["a", "b"], "b", null)).toBe(pref);
    expect(moveModelInOrder(pref, ["a", "b"], "zzz", "a")).toBe(pref);
  });

  it("moves a model among its own kind only: starred rows stay above the rest", () => {
    const pref = { starred: ["a", "b"] };
    const shown = ["a", "b", "c", "d"];
    expect(stepModelInOrder(pref, shown, "c", -1)).toBe(pref);
    expect(stepModelInOrder(pref, shown, "b", 1)).toBe(pref);
    expect(moveModelInOrder(pref, shown, "d", "a")).toBe(pref);
    expect(moveModelInOrder(pref, shown, "a", null)).toBe(pref);
    // The end of a kind is a place in it: after the last starred row, after the last plain one.
    expect(stepModelInOrder(pref, shown, "a", 1)?.order).toEqual(["b", "a", "c", "d"]);
    expect(stepModelInOrder(pref, shown, "c", 1)?.order).toEqual(["a", "b", "d", "c"]);
  });

  it("steps one place up or down, and stops at the ends", () => {
    const shown = ["a", "b", "c"];
    expect(stepModelInOrder(undefined, shown, "b", -1)?.order).toEqual(["b", "a", "c"]);
    expect(stepModelInOrder(undefined, shown, "b", 1)?.order).toEqual(["a", "c", "b"]);
    expect(stepModelInOrder(undefined, shown, "a", -1)).toBeUndefined();
    expect(stepModelInOrder(undefined, shown, "c", 1)).toBeUndefined();
  });
});
