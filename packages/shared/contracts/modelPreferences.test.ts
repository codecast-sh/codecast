import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_CONFIG, dynamicShape, listedModels } from "./agentClients";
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
    expect(modelMoveOp(undefined, ["a", "b", "c"], "c", "a")).toEqual({ op: "move", key: "c", before: "a", shown: ["a", "b", "c"], after: null });
    expect(modelMoveOp(undefined, ["a", "b", "c"], "a", null)).toEqual({ op: "move", key: "a", before: null, shown: ["a", "b", "c"], after: "c" });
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

// What the list reads for a client: the rows the picker draws without "default".
const readList = (agent: string, pref: ClientModelPreference | undefined) =>
  keys(applyModelPreference(listedModels(AGENT_MODEL_CONFIG[agent]), pref).listed).filter((k) => k !== "default");
// The list after dragging `key` before `beforeKey` (null: last), worked out from the list alone.
const expectedAfter = (shown: string[], key: string, beforeKey: string | null) => {
  const rest = shown.filter((k) => k !== key);
  const at = beforeKey === null ? rest.length : rest.indexOf(beforeKey);
  return [...rest.slice(0, at), key, ...rest.slice(at)];
};

describe("a move does what the list showed", () => {
  it("moving a starred model down, with the model above it moved earlier (the review's steps)", () => {
    let pref: ClientModelPreference | undefined;
    const apply = (op: ModelPreferenceOp | undefined) => { expect(op).toBeDefined(); pref = applyModelPreferenceOp(pref, op!); };
    // Opus up once, then star Sonnet and Haiku.
    apply(modelStepOp(pref, readList("claude", pref), "opus", -1));
    expect(readList("claude", pref)).toEqual(["opus", "fable", "sonnet", "haiku"]);
    apply(star("sonnet"));
    apply(star("haiku"));
    expect(readList("claude", pref)).toEqual(["sonnet", "haiku", "opus", "fable"]);
    // Down puts Sonnet below Haiku, however many times it is pressed after that nothing is left to move.
    apply(modelStepOp(pref, readList("claude", pref), "sonnet", 1));
    expect(readList("claude", pref)).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(modelStepOp(pref, readList("claude", pref), "sonnet", 1)).toBeUndefined();
  });

  it("the operation names the row above the new place, and a client that sends only `before` still works", () => {
    const op = modelMoveOp({ starred: ["a", "b"] }, ["a", "b", "c"], "a", "c") as Extract<ModelPreferenceOp, { op: "move" }>;
    expect(op.after).toBe("b");
    const old = { op: "move", key: "a", before: "b", shown: ["a", "b", "c"] } as ModelPreferenceOp;
    expect(applyModelPreferenceOp(undefined, old)?.order).toEqual(["a", "b", "c"]);
    expect(applyModelPreferenceOp(undefined, { ...old, before: null } as ModelPreferenceOp)?.order).toEqual(["b", "c", "a"]);
    expect(() => validateModelPreferenceOp({ ...op, after: "zzz" })).toThrow(/did not show/);
    expect(() => validateModelPreferenceOp({ ...op, after: "a" })).toThrow(/did not show/);
    expect(() => validateModelPreferenceOp({ ...op, after: "x y" })).toThrow(/no model key/);
  });

  it("the first and the last row of each group, up and down, drag to the group's ends", () => {
    const pref = { starred: ["s1", "s2"], order: ["s1", "s2", "u1", "u2", "u3"] };
    const shown = ["s1", "s2", "u1", "u2", "u3"];
    const after = (op: ModelPreferenceOp | undefined) => { expect(op).toBeDefined(); return readCustom(applyModelPreferenceOp(pref, op!), shown); };
    expect(after(modelStepOp(pref, shown, "s1", 1))).toEqual(["s2", "s1", "u1", "u2", "u3"]);
    expect(modelStepOp(pref, shown, "s2", 1)).toBeUndefined();
    expect(modelStepOp(pref, shown, "u1", -1)).toBeUndefined();
    expect(modelStepOp(pref, shown, "u3", 1)).toBeUndefined();
    expect(after(modelStepOp(pref, shown, "u1", 1))).toEqual(["s1", "s2", "u2", "u1", "u3"]);
    // Dragged to the end of its own group (before the first row of the next one, or last).
    expect(after(modelMoveOp(pref, shown, "s1", "u1"))).toEqual(["s2", "s1", "u1", "u2", "u3"]);
    expect(after(modelMoveOp(pref, shown, "u1", null))).toEqual(["s1", "s2", "u2", "u3", "u1"]);
    expect(after(modelMoveOp(pref, shown, "u3", "u1"))).toEqual(["s1", "s2", "u3", "u1", "u2"]);
    expect(after(modelMoveOp(pref, shown, "s2", "s1"))).toEqual(["s2", "s1", "u1", "u2", "u3"]);
  });

  // The order the list reads in for keys the pref knows, with the stars first, as applyModelPreference draws it.
  function readCustom(pref: ClientModelPreference | undefined, shown: string[]) {
    return keys(applyModelPreference(shown.map((key) => ({ key })) as any, pref).listed);
  }

  // The seeded moves, read through `read`: the catalog's own list, or the rail the apps draw.
  const seededMoves = (read: (agent: string, pref: ClientModelPreference | undefined) => string[]) => {
    let seed = 20261222;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    let moves = 0;
    let refused = 0;
    for (const agent of Object.keys(AGENT_MODEL_CONFIG)) {
      const all = read(agent, undefined);
      if (all.length < 2) continue;
      let pref: ClientModelPreference | undefined;
      for (let i = 0; i < 4000; i++) {
        const shown = read(agent, pref);
        const pick = () => all[rand(all.length)];
        const roll = rand(10);
        if (roll < 2) { pref = applyModelPreferenceOp(pref, star(pick())); continue; }
        if (roll === 2) { pref = applyModelPreferenceOp(pref, unstar(pick())); continue; }
        if (roll === 3) { pref = applyModelPreferenceOp(pref, hide(pick())); continue; }
        if (roll === 4 || roll === 5) { pref = applyModelPreferenceOp(pref, show(pick())); continue; }
        if (shown.length < 2) continue;
        const key = shown[rand(shown.length)];
        const step = roll < 8;
        const dir = rand(2) ? 1 : -1;
        const before = rand(shown.length + 1);
        const beforeKey = before === shown.length ? null : shown[before];
        const op = step ? modelStepOp(pref, shown, key, dir as 1 | -1) : modelMoveOp(pref, shown, key, beforeKey);
        const starred = new Set(pref?.starred ?? []);
        if (!op) {
          // Refused only where nothing would change, or where the move would cross the line under the starred rows.
          const at = shown.indexOf(key);
          const want = step ? (dir === 1 ? expectedAfter(shown, key, shown[at + 2] ?? null) : expectedAfter(shown, key, shown[at - 1])) : expectedAfter(shown, key, beforeKey);
          const same = (!step && beforeKey === key) || want.every((k, j) => k === shown[j]) || (step && (dir === 1 ? at === shown.length - 1 : at === 0));
          const crosses = want.some((k, j) => j > 0 && starred.has(k) && !starred.has(want[j - 1]));
          expect(same || crosses).toBe(true);
          refused++;
          continue;
        }
        const at = shown.indexOf(key);
        const want = op.op === "move"
          ? expectedAfter(shown, key, op.before)
          : shown;
        pref = applyModelPreferenceOp(pref, op);
        expect(read(agent, pref)).toEqual(want);
        // Stepping moves one place exactly.
        if (step) expect(want.indexOf(key)).toBe(at + dir);
        moves++;
      }
    }
    expect(moves).toBeGreaterThan(3000);
    expect(refused).toBeGreaterThan(100);
    };

  it("a few thousand seeded moves on every client's list always read the way they were asked", () => {
    seededMoves(readList);
  });

  // The rail a person sees, with a small machine inventory for the clients that read one: the same
  // moves must land where the list showed them when the head is the machine's featured models.
  const smallInventory = (agent: string) => {
    const shape = dynamicShape(AGENT_MODEL_CONFIG[agent]);
    return shape === "bare" ? ["claude-sonnet-5", "claude-opus-5", "gpt-5", "grok-4.6"] : shape ? ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5", "openai/gpt-5", "mistral/mistral-large", "google/gemini-3-pro"] : undefined;
  };
  const railList = (agent: string, pref: ClientModelPreference | undefined) =>
    keys(modelRail({ agentType: agent, launch: false, pref, inventory: smallInventory(agent) })!.models).filter((k) => k !== "default");

  it("the same seeded moves, read through the rail the apps draw from a small machine inventory", () => {
    seededMoves(railList);
  });

  it("two devices with old copies, moves among their operations, lose nothing (seeded)", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * n);
    };
    const agent = "claude";
    const all = readList(agent, undefined);
    for (let round = 0; round < 60; round++) {
      let server: ClientModelPreference | undefined;
      const copies: Array<ClientModelPreference | undefined> = [undefined, undefined];
      // Each device owns the models at its parity: the last thing it did to one is what the server must hold.
      const last = new Map<string, "star" | "hide" | "none">();
      const moved = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const d = rand(2);
        if (rand(5) === 0) copies[d] = server;
        const mine = all.filter((_, j) => j % 2 === d);
        const key = mine[rand(mine.length)];
        const shown = readList(agent, copies[d]);
        const roll = rand(6);
        let op: ModelPreferenceOp | undefined;
        if (roll === 0) op = star(key);
        else if (roll === 1) op = hide(key);
        else if (roll === 2) op = unstar(key);
        else if (roll === 3) op = show(key);
        else if (shown.includes(key)) op = modelStepOp(copies[d], shown, key, rand(2) ? 1 : -1);
        if (!op) continue;
        // Device 1 is an older build: its moves name only `before`, as a client from before `after` does.
        if (d === 1 && op.op === "move") { const { after: _dropped, ...old } = op; op = old as ModelPreferenceOp; expect("after" in op).toBe(false); }
        copies[d] = applyModelPreferenceOp(copies[d], op);
        server = applyModelPreferenceOp(server, op);
        if (op.op === "star") last.set(key, "star");
        else if (op.op === "hide") last.set(key, "hide");
        else if (op.op === "unstar" && last.get(key) === "star") last.set(key, "none");
        else if (op.op === "show" && last.get(key) === "hide") last.set(key, "none");
        else if (op.op === "move") moved.add(key);
      }
      for (const [key, what] of last) {
        expect(!!server?.starred?.includes(key)).toBe(what === "star");
        expect(!!server?.hidden?.includes(key)).toBe(what === "hide");
      }
      for (const key of moved) expect(server?.order).toContain(key);
    }
  });
});
