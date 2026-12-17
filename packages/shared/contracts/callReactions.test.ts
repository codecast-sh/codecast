import { describe, expect, test } from "bun:test";
import {
  CALL_REACTIONS,
  CALL_REACTION_BADGE_MS,
  CALL_REACTION_LABELS,
  CALL_REACTION_MAX_LIVE_PER_PERSON,
  CALL_REACTION_RATE_MAX,
  CALL_REACTION_RATE_WINDOW_MS,
  NO_CALL_REACTIONS,
  applyCallReaction,
  callReactionAnnouncement,
  callReactionToSay,
  callReactionBadge,
  callReactionBadges,
  callReactionForKey,
  callReactionLane,
  callReactionScatter,
  decodeCallReaction,
  encodeCallReaction,
  expireCallReactions,
  nextCallReactionExpiryAt,
  paceCallReaction,
  parseCallReaction,
  type CallReaction,
  type CallReactionState,
} from "./callReactions";

const r = (id: string, identity: string, emoji: CallReaction["emoji"], at: number): CallReaction => ({ id, identity, name: identity, emoji, at });
const fold = (rs: CallReaction[]) => rs.reduce<CallReactionState>(applyCallReaction, NO_CALL_REACTIONS);

describe("call reactions: the set", () => {
  test("every reaction has a label and a number key", () => {
    expect(new Set(CALL_REACTIONS).size).toBe(CALL_REACTIONS.length);
    expect(CALL_REACTIONS.length).toBeLessThanOrEqual(9);
    CALL_REACTIONS.forEach((e, i) => {
      expect(CALL_REACTION_LABELS[e]).toBeTruthy();
      expect(callReactionForKey(String(i + 1))).toBe(e);
    });
  });

  test("a key outside the set sends nothing", () => {
    for (const k of ["0", "9", "a", "12", "", "Enter"]) expect(callReactionForKey(k)).toBeNull();
  });
});

describe("call reactions: the wire", () => {
  test("a reaction round-trips", () => {
    const msg = { t: "reaction", e: "🎉", id: "abc" } as const;
    expect(decodeCallReaction(encodeCallReaction(msg))).toEqual(msg);
  });

  test("only an emoji from the set is drawn", () => {
    const bytes = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
    expect(decodeCallReaction(bytes("not json"))).toBeNull();
    expect(decodeCallReaction(bytes({ t: "reaction", e: "💩", id: "a" }))).toBeNull();
    expect(decodeCallReaction(bytes({ t: "reaction", e: "<b>hi</b>", id: "a" }))).toBeNull();
    expect(decodeCallReaction(bytes({ t: "reaction", e: "👍👍", id: "a" }))).toBeNull();
    expect(decodeCallReaction(bytes({ t: "cursor", e: "👍", id: "a" }))).toBeNull();
    expect(decodeCallReaction(bytes({ t: "reaction", e: "👍" }))).toBeNull();
    expect(decodeCallReaction(bytes({ t: "reaction", e: "👍", id: "x".repeat(49) }))).toBeNull();
    expect(parseCallReaction({ t: "reaction", e: "👍", id: "a", extra: 1 })).toEqual({ t: "reaction", e: "👍", id: "a" });
  });
});

describe("call reactions: what is on screen", () => {
  test("a reaction that arrives twice is drawn once", () => {
    const one = fold([r("a", "u1", "👍", 10)]);
    expect(applyCallReaction(one, r("a", "u1", "👍", 20))).toBe(one);
    // Ids are the sender's own: two people may collide.
    expect(applyCallReaction(one, r("a", "u2", "👍", 20))).toHaveLength(2);
  });

  test("a person past their cap loses their oldest, and nobody else's", () => {
    const many = Array.from({ length: CALL_REACTION_MAX_LIVE_PER_PERSON + 3 }, (_, i) => r(`m${i}`, "u1", "👏", i));
    const state = fold([r("other", "u2", "❤️", 0), ...many]);
    const mine = state.filter((x) => x.identity === "u1");
    expect(mine).toHaveLength(CALL_REACTION_MAX_LIVE_PER_PERSON);
    expect(mine[0]!.id).toBe("m3");
    expect(state.some((x) => x.id === "other")).toBe(true);
  });

  test("reactions expire on this device's clock", () => {
    const state = fold([r("a", "u1", "👍", 1000), r("b", "u2", "🔥", 3000)]);
    expect(nextCallReactionExpiryAt(state)).toBe(1000 + CALL_REACTION_BADGE_MS);
    expect(expireCallReactions(state, 1000 + CALL_REACTION_BADGE_MS - 1)).toBe(state);
    expect(expireCallReactions(state, 1000 + CALL_REACTION_BADGE_MS).map((x) => x.id)).toEqual(["b"]);
    expect(nextCallReactionExpiryAt(NO_CALL_REACTIONS)).toBeNull();
  });

  test("a run leaves together, so its count never ticks back down", () => {
    const ttl = CALL_REACTION_BADGE_MS;
    const state = fold([r("a", "u1", "👏", 0), r("b", "u1", "👏", 1000), r("x", "u2", "👍", 500), r("c", "u1", "👏", 2000)]);
    // u1's first clap is past its own life, and stays while the run does.
    const mid = expireCallReactions(state, ttl + 600);
    expect(mid.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(callReactionBadge(mid, "u1")!.count).toBe(3);
    // The timer is armed for a moment something actually leaves.
    expect(nextCallReactionExpiryAt(mid)).toBe(2000 + ttl);
    expect(expireCallReactions(mid, 2000 + ttl)).toEqual([]);
    // A different emoji in between breaks the run: the older one leaves alone.
    const broken = fold([r("a", "u1", "👏", 0), r("b", "u1", "🔥", 1000), r("c", "u1", "👏", 2000)]);
    expect(expireCallReactions(broken, ttl).map((x) => x.id)).toEqual(["b", "c"]);
  });

  test("the badge is a person's latest, counted while they repeat it", () => {
    const state = fold([
      r("a", "u1", "👍", 1),
      r("b", "u1", "👏", 2),
      r("x", "u2", "😂", 3),
      r("c", "u1", "👏", 4),
      r("d", "u1", "👏", 5),
    ]);
    expect(callReactionBadge(state, "u1")).toMatchObject({ emoji: "👏", count: 3, at: 5, id: "d" });
    expect(callReactionBadge(state, "u2")).toMatchObject({ emoji: "😂", count: 1 });
    expect(callReactionBadge(state, "nobody")).toBeNull();
    expect([...callReactionBadges(state).keys()]).toEqual(["u1", "u2"]);
  });
});

describe("call reactions: pace", () => {
  test("applause passes, a flood does not, and the window reopens", () => {
    let recent: number[] = [];
    for (let i = 0; i < CALL_REACTION_RATE_MAX; i++) {
      const res = paceCallReaction(recent, 100 + i);
      expect(res.ok).toBe(true);
      recent = res.recent;
    }
    const blocked = paceCallReaction(recent, 200);
    expect(blocked.ok).toBe(false);
    expect(blocked.recent).toHaveLength(CALL_REACTION_RATE_MAX);
    expect(paceCallReaction(blocked.recent, 100 + CALL_REACTION_RATE_WINDOW_MS).ok).toBe(true);
  });
});

test("an emoji's drift is its own and never changes", () => {
  const a = callReactionScatter("abc", 1);
  expect(callReactionScatter("abc", 1)).toBe(a);
  expect(a).toBeGreaterThanOrEqual(0);
  expect(a).toBeLessThan(1);
  // Another reaction, or another axis of the same one, lands somewhere else.
  expect(new Set([a, callReactionScatter("abd", 1), callReactionScatter("abc", 2)]).size).toBe(3);
});

test("an emoji climbs a side of the tile, never the middle where the face is", () => {
  const lanes = Array.from({ length: 300 }, (_, i) => callReactionLane(`r${i}`));
  for (const x of lanes) {
    expect(Math.abs(x)).toBeGreaterThanOrEqual(0.45);
    expect(Math.abs(x)).toBeLessThanOrEqual(1);
  }
  // Both sides are used.
  expect(lanes.some((x) => x < 0) && lanes.some((x) => x > 0)).toBe(true);
});

test("what is said aloud is the newest reaction somebody else sent, never my own", () => {
  const r = (id: string, mine?: boolean) => ({ id, identity: mine ? "u-me" : "u-maya", name: "", emoji: "👏" as const, at: 1, mine });
  expect(callReactionToSay([])).toBeNull();
  expect(callReactionToSay([r("a", true)])).toBeNull();
  expect(callReactionToSay([r("a"), r("b", true)])?.id).toBe("a");
  expect(callReactionToSay([r("a"), r("b", true), r("c")])?.id).toBe("c");
});

test("what a screen reader hears names the person and the reaction, never the glyph", () => {
  expect(callReactionAnnouncement({ name: "Maya Chen", emoji: "👏" })).toBe("Maya Chen reacted: Clap");
  expect(callReactionAnnouncement({ name: "", emoji: "🔥" })).toBe("Someone reacted: Fire");
});
