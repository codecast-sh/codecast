// When the "Since you looked" tile is due: the person's default, and a session's
// own choice that wins over it in both directions.
// Run: bun test lib/recapSetting.test.ts
import { describe, expect, test } from "bun:test";
import { RECAP_DEFAULT_MIN, foldPatch, recapDue, recapPrefsOf, sessionChoicePatch, withEntry, type RecapClientUI } from "./recapSetting";

const visit = (new_count: number, more = false) => ({ new_count, more });
const due = (ui: RecapClientUI | undefined, v: ReturnType<typeof visit>, id = "c1") => recapDue(recapPrefsOf(ui, id), v);

describe("the person's default", () => {
  test("a person who never chose gets the tile from ten new messages, not before", () => {
    expect(RECAP_DEFAULT_MIN).toBe(10);
    expect(due(undefined, visit(9))).toBe(false);
    expect(due(undefined, visit(10))).toBe(true);
    expect(due({}, visit(34))).toBe(true);
  });

  test("always shows it for any news, off never does, and N is the person's own", () => {
    expect(due({ recap_mode: "always" }, visit(1))).toBe(true);
    expect(due({ recap_mode: "off" }, visit(99, true))).toBe(false);
    expect(due({ recap_mode: "min", recap_min: 20 }, visit(19))).toBe(false);
    expect(due({ recap_mode: "min", recap_min: 20 }, visit(20))).toBe(true);
  });

  test("a count that is only a floor, or unknown, counts as news", () => {
    expect(due(undefined, visit(0, true))).toBe(true);
    expect(due({ recap_mode: "min", recap_min: 50 }, visit(99, true))).toBe(true);
  });

  test("nonsense in the stored values falls back to the default", () => {
    expect(recapPrefsOf({ recap_mode: "weekly" as any, recap_min: -3 }, "c1")).toEqual({ mode: "min", min: 10, session: "default" });
    expect(recapPrefsOf({ recap_sessions: { c1: "sometimes" as any } }, "c1").session).toBe("default");
  });
});

describe("a session's own choice wins, in both directions", () => {
  test("off for this session beats a default that would show it", () => {
    expect(due({ recap_mode: "always", recap_sessions: { c1: "off" } }, visit(50))).toBe(false);
    expect(due({ recap_mode: "min", recap_sessions: { c1: "off" } }, visit(50))).toBe(false);
    // Another session keeps the default.
    expect(due({ recap_mode: "always", recap_sessions: { c1: "off" } }, visit(50), "c2")).toBe(true);
  });

  test("always for this session beats a default that would hide it", () => {
    expect(due({ recap_mode: "off", recap_sessions: { c1: "always" } }, visit(1))).toBe(true);
    expect(due({ recap_mode: "min", recap_min: 50, recap_sessions: { c1: "always" } }, visit(2))).toBe(true);
    expect(due({ recap_mode: "off", recap_sessions: { c1: "always" } }, visit(1), "c2")).toBe(false);
  });

  test("using the default again removes the entry, and the default decides", () => {
    const sessions = withEntry({ c1: "always" as const, c2: "off" as const }, "c1", undefined);
    expect(sessions).toEqual({ c2: "off" });
    expect(due({ recap_mode: "off", recap_sessions: sessions }, visit(50))).toBe(false);
  });
});

describe("the maps stay bounded", () => {
  test("past the cap the oldest entries leave first", () => {
    let map: Record<string, true> = {};
    for (let i = 0; i < 230; i++) map = withEntry(map, `c${i}`, true as const);
    expect(Object.keys(map)).toHaveLength(200);
    expect(map.c0).toBeUndefined();
    expect(map.c229).toBe(true);
  });
});

describe("the writes the settings make", () => {
  test("a session's choice is stored, and the default removes it", () => {
    const always = sessionChoicePatch(undefined, "c1", "always");
    expect(always).toEqual({ recap_sessions: { c1: "always" } });
    expect(sessionChoicePatch({ recap_sessions: { c1: "always", c2: "off" } }, "c1", "default")).toEqual({ recap_sessions: { c2: "off" } });
    expect(due({ recap_mode: "off", ...always }, visit(1))).toBe(true);
  });

  test("a folded tile is stored, and opening it removes the entry", () => {
    expect(foldPatch(undefined, "c1", false)).toEqual({ recap_folded: { c1: true } });
    expect(foldPatch({ recap_folded: { c1: true, c2: true } }, "c1", true)).toEqual({ recap_folded: { c2: true } });
  });
});
