import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_CONFIG } from "./agentClients";
import { featuredModelsFor, launchRailOptions, liveRailOptions, modelInventoryIds, modelRail } from "./modelRail";
import {
  MAX_MODEL_PREFERENCE_IDS,
  applyModelPreference,
  applyModelPreferenceOp,
  modelMoveOp,
  modelStepOp,
  validateClientModelPreference,
  validateModelPreferenceOp,
  type ClientModelPreference,
  type ModelPreferenceOp,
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

describe("modelRail: the one decision both apps draw", () => {
  const acme = ["acme/foo", "acme/bar"];
  const rail = (agentType: string, inventory: string[] | undefined, pref?: ClientModelPreference, keep?: string[], launch = true) =>
    modelRail({ agentType, launch, inventory, pref, keep });

  it("a static client is its catalog as arranged, with the default row first", () => {
    const r = rail("claude_code", undefined, { starred: ["sonnet"], hidden: ["fable"] })!;
    expect(keys(r.models)).toEqual(["default", "sonnet", "opus", "haiku"]);
    expect(keys(r.hidden)).toEqual(["fable"]);
    expect(r.efforts[0]).toBe("default");
    expect(rail("claude_code", undefined, undefined, undefined, false)!.efforts[0]).not.toBe("default");
  });

  it("a machine that reports only models the featured families miss falls back to the catalog", () => {
    const r = rail("opencode", acme)!;
    expect(keys(r.models)).toEqual(keys(listedModelsOf("opencode")));
    expect(r.hidden).toEqual([]);
  });

  it("starring one of them lists Default and that model, the same list for web and phone", () => {
    const r = rail("opencode", acme, { starred: ["acme/foo"] })!;
    expect(keys(r.models)).toEqual(["default", "acme/foo"]);
    expect(r.hidden).toEqual([]);
  });

  it("a person who hid every featured model gets an empty head and the hidden list", () => {
    const inv = ["anthropic/claude-sonnet-5", "openai/gpt-5"];
    const featured = keys(featuredModelsFor("opencode", inv));
    expect(featured.length).toBeGreaterThan(0);
    const r = rail("opencode", inv, { hidden: featured })!;
    expect(keys(r.models)).toEqual(["default"]);
    expect(keys(r.hidden).sort()).toEqual([...featured].sort());
  });

  it("a hidden inventory model the catalog lacks is listed once under hidden, in the fallback case too", () => {
    const r = rail("opencode", acme, { hidden: ["acme/bar"] })!;
    expect(keys(r.hidden).filter((k) => k === "acme/bar")).toEqual(["acme/bar"]);
    expect(keys(r.models)).not.toContain("acme/bar");
    // A hidden model the machine does not report shows nowhere.
    expect(keys(rail("opencode", acme, { hidden: ["ghost/model"] })!.hidden)).not.toContain("ghost/model");
  });

  it("a hidden model the session is on stays listed, and not under hidden as well", () => {
    const inv = ["anthropic/claude-sonnet-5", "openai/gpt-5"];
    const r = rail("opencode", inv, { hidden: ["anthropic/claude-sonnet-5"] }, ["anthropic/claude-sonnet-5"], false)!;
    expect(keys(r.models)).toContain("anthropic/claude-sonnet-5");
    expect(keys(r.hidden)).not.toContain("anthropic/claude-sonnet-5");
  });

  it("before any machine reported, a dynamic client is its catalog", () => {
    expect(keys(rail("opencode", undefined)!.models)).toEqual(keys(listedModelsOf("opencode")));
    expect(keys(rail("opencode", [], { starred: ["acme/foo"] })!.models)).toEqual(keys(listedModelsOf("opencode")));
  });
});

function listedModelsOf(agent: string) {
  return launchRailOptions(AGENT_MODEL_CONFIG[agent]).models;
}

describe("modelInventoryIds", () => {
  const devices = [
    { device_id: "a", model_inventory: { clients: { opencode: ["z/last", "a/first"] } } },
    { device_id: "b", model_inventory: { clients: { opencode: ["m/mid", "a/first"] } } },
    { device_id: "c", model_inventory: { clients: {} } },
  ];

  it("reads the session's own machine when it reported", () => {
    expect(modelInventoryIds(devices, "opencode", "b")).toEqual(["a/first", "m/mid"]);
  });

  it("falls back to the union across machines when the machine is unknown or silent", () => {
    expect(modelInventoryIds(devices, "opencode")).toEqual(["a/first", "m/mid", "z/last"]);
    expect(modelInventoryIds(devices, "opencode", "c")).toEqual(["a/first", "m/mid", "z/last"]);
    expect(modelInventoryIds(devices, "opencode", "gone")).toEqual(["a/first", "m/mid", "z/last"]);
  });

  it("is empty for a static client and before any machine reported", () => {
    expect(modelInventoryIds(devices, "claude_code", "a")).toEqual([]);
    expect(modelInventoryIds(null, "opencode")).toEqual([]);
    expect(modelInventoryIds([], "opencode")).toEqual([]);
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

const star = (key: string): ModelPreferenceOp => ({ op: "star", key });
const unstar = (key: string): ModelPreferenceOp => ({ op: "unstar", key });
const hide = (key: string): ModelPreferenceOp => ({ op: "hide", key });
const show = (key: string): ModelPreferenceOp => ({ op: "show", key });
const move = (key: string, before: string | null, shown: string[]): ModelPreferenceOp => ({ op: "move", key, before, shown });
const run = (pref: ClientModelPreference | undefined, ...ops: ModelPreferenceOp[]) => ops.reduce((p, op) => applyModelPreferenceOp(p, op), pref);

describe("applying an operation to a stored preference", () => {
  it("starring shows a hidden model, hiding drops its star, and each undoes to nothing", () => {
    expect(run({ hidden: ["a"] }, star("a"))).toEqual({ starred: ["a"] });
    expect(run({ starred: ["a"] }, hide("a"))).toEqual({ hidden: ["a"] });
    expect(run(undefined, star("a"), unstar("a"))).toBeUndefined();
    expect(run(undefined, hide("a"), show("a"))).toBeUndefined();
  });

  it("every operation is safe to repeat: a replay changes nothing", () => {
    const start = { starred: ["x"], hidden: ["y"], order: ["a", "b", "c"] };
    for (const op of [star("a"), unstar("a"), hide("b"), show("b"), move("c", "a", ["a", "b", "c"])]) {
      const once = applyModelPreferenceOp(start, op);
      expect(applyModelPreferenceOp(once, op)).toEqual(once);
    }
    // The case a toggle gets wrong: starring a starred model keeps the star.
    expect(run(undefined, star("a"), star("a"))).toEqual({ starred: ["a"] });
    expect(run({ hidden: ["a"] }, show("a"), show("a"))).toBeUndefined();
  });

  it("refuses the default row, a bad key and a full list, and says so", () => {
    expect(() => applyModelPreferenceOp(undefined, star("default"))).toThrow(/no model key/);
    expect(() => applyModelPreferenceOp(undefined, star("a b"))).toThrow(/no model key/);
    const fullStars = { starred: Array.from({ length: MAX_MODEL_PREFERENCE_IDS }, (_, i) => `m${i}`) };
    expect(() => applyModelPreferenceOp(fullStars, star("extra"))).toThrow(/more than 200/);
    // A model already on a full list is still starred, and unstarring frees a place.
    expect(applyModelPreferenceOp(fullStars, star("m3"))).toEqual(fullStars);
    expect(applyModelPreferenceOp(fullStars, unstar("m3"))?.starred?.length).toBe(MAX_MODEL_PREFERENCE_IDS - 1);
    const fullHidden = { hidden: Array.from({ length: MAX_MODEL_PREFERENCE_IDS }, (_, i) => `m${i}`) };
    expect(() => applyModelPreferenceOp(fullHidden, hide("extra"))).toThrow(/more than 200/);
  });

  it("validates the operation itself", () => {
    expect(() => validateModelPreferenceOp({ op: "toggle", key: "a" })).toThrow(/Unknown model preference operation/);
    expect(() => validateModelPreferenceOp({ op: "star", key: "a", extra: 1 })).toThrow(/Unknown/);
    expect(() => validateModelPreferenceOp(null)).toThrow(/object/);
    expect(() => validateModelPreferenceOp({ op: "move", key: "a", before: "b", shown: ["b"] })).toThrow(/did not show/);
    expect(() => validateModelPreferenceOp({ op: "move", key: "a", before: "x y", shown: ["a"] })).toThrow(/no model key/);
    expect(() => validateModelPreferenceOp({ op: "move", key: "a", before: "b", shown: ["a"] })).toThrow(/did not show/);
    expect(() => validateModelPreferenceOp({ op: "move", key: "a", before: null, shown: ["a", "a"] })).toThrow(/repeats/);
    expect(() => validateModelPreferenceOp({ op: "move", key: "a", before: null, shown: Array.from({ length: 201 }, (_, i) => `m${i}`).concat("a") })).toThrow(/more than 200/);
  });

  it("a move keeps a newer stored order and the shown list never replaces it", () => {
    // The server holds an order the mover never saw (x, y beyond what it showed).
    const moved = applyModelPreferenceOp({ order: ["x", "a", "y", "b"] }, move("c", "a", ["a", "b", "c"]));
    expect(moved?.order).toEqual(["x", "c", "a", "y", "b"]);
    // From nothing stored, the shown order becomes the order.
    expect(applyModelPreferenceOp(undefined, move("a", null, ["a", "b", "c"]))?.order).toEqual(["b", "c", "a"]);
  });

  it("a shown key the stored order lacks joins beside its shown neighbour", () => {
    const moved = applyModelPreferenceOp({ order: ["b", "z"] }, move("a", "b", ["a", "b", "c"]));
    // b is in the order, a is moved before it, and c joins right after b.
    expect(moved?.order).toEqual(["a", "b", "c", "z"]);
  });

  it("a move across the star line stored by a stale client only stores an order", () => {
    const stored = { starred: ["s"], order: ["s", "a"] };
    // The client saw s unstarred, and moved a before s: the server knows s is starred now.
    const moved = applyModelPreferenceOp(stored, move("a", "s", ["s", "a"]));
    expect(moved?.starred).toEqual(["s"]);
    expect(moved?.order).toEqual(["a", "s"]);
  });

  it("a full order drops the tail the person is not looking at, never a shown key", () => {
    const tail = Array.from({ length: MAX_MODEL_PREFERENCE_IDS }, (_, i) => `t${i}`);
    const moved = applyModelPreferenceOp({ order: tail }, move("a", null, ["a", "b"]));
    expect(moved?.order?.length).toBe(MAX_MODEL_PREFERENCE_IDS);
    expect(moved?.order).toContain("a");
    expect(moved?.order).toContain("b");
  });
});

describe("the client's move and step operations", () => {
  it("a move names the key, where it goes and the keys the person saw", () => {
    expect(modelMoveOp(undefined, ["a", "b", "c"], "c", "a")).toEqual({ op: "move", key: "c", before: "a", shown: ["a", "b", "c"] });
    expect(modelMoveOp(undefined, ["a", "b", "c"], "a", null)).toEqual({ op: "move", key: "a", before: null, shown: ["a", "b", "c"] });
  });

  it("does nothing when a move changes nothing", () => {
    expect(modelMoveOp(undefined, ["a", "b"], "a", "b")).toBeUndefined();
    expect(modelMoveOp(undefined, ["a", "b"], "b", null)).toBeUndefined();
    expect(modelMoveOp(undefined, ["a", "b"], "zzz", "a")).toBeUndefined();
  });

  it("moves a model among its own kind only: starred rows stay above the rest", () => {
    const pref = { starred: ["s1", "s2"] };
    const shown = ["s1", "s2", "a", "b"];
    expect(modelMoveOp(pref, shown, "s2", "s1")).toBeDefined();
    expect(modelMoveOp(pref, shown, "a", "s1")).toBeUndefined();
    expect(modelMoveOp(pref, shown, "s1", "a")).toBeDefined();
    expect(modelMoveOp(pref, shown, "s1", "b")).toBeUndefined();
    expect(modelMoveOp(pref, shown, "s1", null)).toBeUndefined();
    expect(modelMoveOp(pref, shown, "a", null)).toBeDefined();
  });

  it("steps one place up or down, and stops at the ends", () => {
    const shown = ["a", "b", "c"];
    expect(run(undefined, modelStepOp(undefined, shown, "b", -1)!)?.order).toEqual(["b", "a", "c"]);
    expect(run(undefined, modelStepOp(undefined, shown, "b", 1)!)?.order).toEqual(["a", "c", "b"]);
    expect(modelStepOp(undefined, shown, "a", -1)).toBeUndefined();
    expect(modelStepOp(undefined, shown, "c", 1)).toBeUndefined();
  });
});
