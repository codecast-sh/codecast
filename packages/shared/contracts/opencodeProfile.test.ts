import { describe, expect, test } from "bun:test";
import {
  MAX_OPENCODE_MODELS_PER_PROFILE,
  MAX_OPENCODE_MODELS_TOTAL,
  MAX_OPENCODE_PROFILES,
  isOpencodeModelId,
  isOpencodeModelName,
  isOpencodeProfileId,
  normalizeOpencodeProfileInventory,
  opencodeStoreNote,
} from "./opencodeProfile";

describe("the profile id rule", () => {
  test("takes lowercase ids", () => {
    for (const id of ["go", "kimi", "work.2", "a_b-c", "0", "a".repeat(41)]) expect(isOpencodeProfileId(id)).toBe(true);
  });

  test("an uppercase letter is never an id, so two profiles cannot share one folder on a case-insensitive disk", () => {
    for (const id of ["Kimi", "Work", "wORK", "work.2X", "A"]) expect(isOpencodeProfileId(id)).toBe(false);
  });

  test("nothing path-like, hidden, spaced or oversized is an id", () => {
    const bad = ["", "a".repeat(42), "-lead", ".hidden", "_x", "..", "a/b", "a\\b", "../etc", "/abs", "~", "~/x", "a b", "a\nb", "a\0b", "C:\\x", "a:b", "go;rm", "$HOME", "é"];
    for (const id of bad) expect(isOpencodeProfileId(id)).toBe(false);
  });
});

describe("the model id rule", () => {
  test("takes provider/model ids and bare ids", () => {
    for (const id of ["opencode-go/kimi-k2.6", "kimi-code-plan-global/k2", "moonshotai/kimi-k2", "glm-5.4"]) expect(isOpencodeModelId(id)).toBe(true);
  });

  test("a url, a path, a dot-dot segment or odd characters are not a model id", () => {
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    for (const id of ["", "bad model", url, "../x", "a/../b", "a/./b", "/abs/x", "~/x", "a\nb", "a;b", "x".repeat(300)]) expect(isOpencodeModelId(id)).toBe(false);
  });

  test("a model name is short text without a url", () => {
    expect(isOpencodeModelName("Kimi K2")).toBe(true);
    expect(isOpencodeModelName("A".repeat(81))).toBe(false);
    expect(isOpencodeModelName(["https:", "", "gateway.invalid"].join("/"))).toBe(false);
  });
});

describe("normalizeOpencodeProfileInventory", () => {
  const many = (count: number, of: (index: number) => unknown) => Array.from({ length: count }, (_, index) => of(index));

  test("keeps a good report as it is", () => {
    const report = {
      collected_at: 5, can_launch: true, live_profile: true,
      profiles: [{ id: "go", models: [{ id: "opencode-go/kimi-k2.6", name: "Kimi K2.6" }, { id: "opencode-go/glm-5" }] }, { id: "kimi", models: [] }],
    };
    expect(normalizeOpencodeProfileInventory(report)).toEqual(report);
  });

  test("caps are 16 profiles and 200 models", () => {
    expect([MAX_OPENCODE_PROFILES, MAX_OPENCODE_MODELS_PER_PROFILE]).toEqual([16, 200]);
    const kept = normalizeOpencodeProfileInventory({ profiles: [
      { id: "big", models: many(250, (i) => ({ id: `p/m-${i}` })) },
      ...many(30, (i) => ({ id: `p${i}`, models: [] })),
    ] })!;
    expect(kept.profiles).toHaveLength(MAX_OPENCODE_PROFILES);
    expect(kept.profiles[0].models).toHaveLength(MAX_OPENCODE_MODELS_PER_PROFILE);
  });

  test("the models of all profiles together stop at 400, a profile past that is kept with none", () => {
    expect(MAX_OPENCODE_MODELS_TOTAL).toBe(400);
    const profile = (id: string, count: number) => ({ id, models: many(count, (i) => ({ id: `${id}/m-${i}` })) });
    const kept = normalizeOpencodeProfileInventory({ profiles: [profile("a", 250), profile("b", 250), profile("c", 250), profile("d", 5)] })!;
    expect(kept.profiles.map((p) => [p.id, p.models.length])).toEqual([["a", 200], ["b", 200], ["c", 0], ["d", 0]]);
    expect(kept.profiles.flatMap((p) => p.models)).toHaveLength(MAX_OPENCODE_MODELS_TOTAL);
    // a repeat or an invalid model spends none of the total
    const mixed = normalizeOpencodeProfileInventory({ profiles: [{ id: "a", models: [{ id: "p/m" }, { id: "p/m" }, { id: "bad model" }] }, profile("b", 200), profile("c", 200)] })!;
    expect(mixed.profiles.map((p) => p.models.length)).toEqual([1, 200, 199]);
  });

  test("an invalid profile or model is dropped alone, a repeat counts once", () => {
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    const kept = normalizeOpencodeProfileInventory({ collected_at: "yesterday", profiles: [
      null, "go", 7, { id: "../etc", models: [] }, { id: "a/b", models: [] }, { id: "no models" }, { id: "-lead", models: [] },
      { id: "go", models: [null, { id: "bad model" }, { id: url }, { id: "../x" }, { id: "p/m-1", name: "A".repeat(81) }, { id: "p/m-1" }, { id: "p/m-2", name: "Model Two" }] },
      { id: "go", models: [{ id: "p/other" }] },
    ] })!;
    expect(kept.profiles).toEqual([{ id: "go", models: [{ id: "p/m-1" }, { id: "p/m-2", name: "Model Two" }] }]);
    expect(Number.isFinite(kept.collected_at)).toBe(true);
  });

  test("only the known keys survive, whatever else a daemon sends", () => {
    const kept = normalizeOpencodeProfileInventory({
      hash: "theirs", collected_at: 1, unexpected: "sentinel-top", can_launch: "yes", live_profile: 1,
      profiles: [{ id: "go", home: "sentinel-path", baseURL: "sentinel-url", apiKey: "sentinel-key", models: [{ id: "p/m", extra: "sentinel-model" }] }],
    })!;
    expect(kept).toEqual({ collected_at: 1, profiles: [{ id: "go", models: [{ id: "p/m" }] }] });
    expect(JSON.stringify(kept)).not.toContain("sentinel");
  });

  test("no readable profile list gives null", () => {
    for (const raw of [undefined, null, "nonsense", 7, true, [], {}, { profiles: "go" }, { profiles: {} }]) expect(normalizeOpencodeProfileInventory(raw)).toBeNull();
  });

  test("an empty list is a report, a bad timestamp falls back to now", () => {
    const before = Date.now();
    const kept = normalizeOpencodeProfileInventory({ collected_at: -1, profiles: [] })!;
    expect(kept.profiles).toEqual([]);
    expect(kept.collected_at).toBeGreaterThanOrEqual(before);
  });
});

describe("opencodeStoreNote", () => {
  test("a machine that is beating and cannot read an OpenCode store, with a newer codecast to take, says to update", () => {
    expect(opencodeStoreNote({ online: true, opencode_store_unreadable: true, update_available: "1.2.3" })).toBe("Can't read this OpenCode version, update codecast");
  });

  test("on the newest codecast, or one with no check yet, it does not send the person to an update that is not there", () => {
    expect(opencodeStoreNote({ online: true, opencode_store_unreadable: true })).toBe("Can't read this OpenCode version yet");
    expect(opencodeStoreNote({ online: true, opencode_store_unreadable: true, update_available: "" })).toBe("Can't read this OpenCode version yet");
    expect(opencodeStoreNote({ online: true, opencode_store_unreadable: true, update_available: null })).toBe("Can't read this OpenCode version yet");
  });

  test("no note from a daemon that does not send the field, or one that reads its store", () => {
    expect(opencodeStoreNote({ online: true })).toBeNull();
    expect(opencodeStoreNote({ online: true, update_available: "1.2.3" })).toBeNull();
    expect(opencodeStoreNote({ online: true, opencode_store_unreadable: false })).toBeNull();
    expect(opencodeStoreNote({ online: true, opencode_store_unreadable: null })).toBeNull();
  });

  test("no note from a machine that is not beating", () => {
    expect(opencodeStoreNote({ online: false, opencode_store_unreadable: true, update_available: "1.2.3" })).toBeNull();
  });
});
