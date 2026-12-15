import { describe, expect, it } from "bun:test";
import { PRIORITY_HANDICAPS_KEY, priorityHandicapsOf, priorityOrderSig, priorityPlaceReader, publishedHandicaps, rankLabelOf, rankTitle, sortByPriority } from "../priorityOrder";
import { priorityRankOfFromState } from "../priorityChips";
import { priorityChipKeysOf } from "../workProjects";

// Weighted (the filter menu's Priorities section): a mod's local half publishes
// each workspace's handicap for the hour, and while Weighted is on every rank
// reads rank + handicap: the sort, Top N, and the chip's "+N".

const ME = "user_me";
const PERSONAL = `user:${ME}`;
const UNION = "team:union";

const priority = (id: string, rank: number, workspace: string, user_id = ME) => ({
  _id: id, short_id: `pri-${id}`, title: `${id} title`, status: "active", ai_rank: rank, person_pos: null, workspace,
  last_active_at: 0, user_id, mine: user_id === ME, counts: { critical_done: 0, critical_total: 0 },
});

const modRow = (id: string, value: unknown, extra: Record<string, unknown> = {}) => ({
  _id: id, mod_id: "mod1", user_id: ME, key: PRIORITY_HANDICAPS_KEY, value, updated_at: 1, ...extra,
});

const state = (opts: { weighted?: boolean; handicaps?: unknown; enabled?: boolean } = {}) => ({
  currentUser: { _id: ME },
  clientState: { ui: { active_team_id: null, inbox_priority_weighted: opts.weighted ?? true } },
  priorities: {
    p1: priority("p1", 1, PERSONAL),
    p2: priority("p2", 2, PERSONAL),
    u1: priority("u1", 1, UNION),
  } as any,
  priorityRanks: {
    u1: { _id: "u1", workspace: UNION, rank: 1, short_id: "pri-u1", title: "u1 title" },
  },
  sessions: {
    s1: { _id: "s1", priority_id: "p1" },
    s2: { _id: "s2", priority_id: "p2" },
    su: { _id: "su", priority_id: "u1" },
  },
  mods: { mod1: { enabled: opts.enabled ?? true } },
  modState: { r1: modRow("r1", opts.handicaps ?? { [PERSONAL]: 2.4, [UNION]: 0 }) },
});

describe("publishedHandicaps", () => {
  it("reads the viewer's own enabled mod, rounded to whole ranks", () => {
    expect(publishedHandicaps(state())).toEqual({ [PERSONAL]: 2, [UNION]: 0 });
  });

  it("ignores a disabled mod, a teammate's mod, another key, and values that are not numbers", () => {
    expect(publishedHandicaps(state({ enabled: false }))).toBeNull();
    const s = state();
    s.modState = { r1: modRow("r1", { [PERSONAL]: 1 }, { user_id: "user_teammate" }) };
    expect(publishedHandicaps(s)).toBeNull();
    s.modState = { r1: modRow("r1", { [PERSONAL]: 1 }, { key: "status" }) };
    expect(publishedHandicaps(s)).toBeNull();
    expect(publishedHandicaps(state({ handicaps: { [PERSONAL]: "2", [UNION]: Number.NaN, other: 1 } }))).toEqual({ other: 1 });
  });

  it("takes the newest when two mods publish", () => {
    const s = state();
    s.mods = { mod1: { enabled: true }, mod2: { enabled: true } };
    s.modState = { r1: modRow("r1", { [PERSONAL]: 1 }, { updated_at: 5 }), r2: modRow("r2", { [PERSONAL]: 3 }, { mod_id: "mod2", updated_at: 9 }) };
    expect(publishedHandicaps(s)).toEqual({ [PERSONAL]: 3 });
  });

  it("applies only while Weighted is on", () => {
    expect(priorityHandicapsOf(state({ weighted: false }))).toBeNull();
    expect(priorityHandicapsOf(state())).toEqual({ [PERSONAL]: 2, [UNION]: 0 });
  });
});

describe("the order while Weighted is on", () => {
  it("sorts by rank + handicap: personal #1 +2 falls below Union #1", () => {
    const placeOf = priorityPlaceReader(state());
    const rows = [{ _id: "s1" }, { _id: "s2" }, { _id: "su" }];
    expect(sortByPriority(rows, placeOf).map((r) => r._id)).toEqual(["su", "s1", "s2"]);
    const off = priorityPlaceReader(state({ weighted: false }));
    expect(sortByPriority(rows, off).map((r) => r._id)).toEqual(["s1", "su", "s2"]);
  });

  it("labels the chip with the rank and its handicap", () => {
    const placeOf = priorityPlaceReader(state());
    const label = rankLabelOf(placeOf({ _id: "s1" }))!;
    expect(label.rank).toBe(1);
    expect(label.handicap).toBe(2);
    expect(rankTitle(label, null)).toBe("Your priority #1: p1 title, +2 for the hour");
    expect(rankLabelOf(placeOf({ _id: "su" }))!.handicap).toBeUndefined();
    expect(rankLabelOf(priorityPlaceReader(state({ weighted: false }))({ _id: "s1" }))!.handicap).toBeUndefined();
  });

  it("cuts Top N on rank + handicap", () => {
    const rankOf = priorityRankOfFromState(state());
    expect(rankOf({ _id: "s1" })).toBe(3);
    expect(rankOf({ _id: "s2" })).toBe(4);
    expect(priorityChipKeysOf(rankOf({ _id: "s2" }))).not.toContain("pr:3");
    expect(priorityRankOfFromState(state({ weighted: false }))({ _id: "s2" })).toBe(2);
  });

  it("wakes the order when the handicaps or Weighted change", () => {
    const base = priorityOrderSig(state());
    expect(priorityOrderSig(state({ weighted: false }))).not.toBe(base);
    expect(priorityOrderSig(state({ handicaps: { [PERSONAL]: 1 } }))).not.toBe(base);
    expect(priorityOrderSig(state())).toBe(base);
  });
});
