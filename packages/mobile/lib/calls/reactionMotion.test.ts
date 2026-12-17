import { expect, test } from "bun:test";
import { CALL_REACTION_BADGE_MS, CALL_REACTION_FLOAT_MS } from "@codecast/shared/contracts/callReactions";
import { CALL_CONTROL_SLOTS, badgeLife, callControlSize, reactionFlight, shouldAnnounceReaction } from "./reactionMotion";

const big = { width: 360, height: 480 };
const strip = { width: 72, height: 96 };

test("a reaction stays inside its own tile, whatever the tile's size", () => {
  for (const box of [big, strip, { width: 92, height: 124 }]) {
    for (let i = 0; i < 200; i++) {
      const f = reactionFlight({ id: `r${i}`, at: 0 }, box, 0)!;
      expect(f.left).toBeGreaterThanOrEqual(0);
      expect(f.left + f.size).toBeLessThanOrEqual(box.width);
      // It starts above the foot and stops under the top edge.
      expect(f.bottom + f.rise + f.size).toBeLessThanOrEqual(box.height);
      expect(Math.abs(f.sway)).toBeLessThanOrEqual(22);
      expect(Math.abs(f.tilt)).toBeLessThanOrEqual(16);
    }
  }
});

test("a small tile draws a small emoji", () => {
  expect(reactionFlight({ id: "a", at: 0 }, strip, 0)!.size).toBeLessThan(reactionFlight({ id: "a", at: 0 }, big, 0)!.size);
});

test("the same reaction flies the same way on every render", () => {
  expect(reactionFlight({ id: "a", at: 0 }, big, 0)).toEqual(reactionFlight({ id: "a", at: 0 }, big, 0));
  expect(reactionFlight({ id: "a", at: 0 }, big, 0)!.left).not.toBe(reactionFlight({ id: "b", at: 0 }, big, 0)!.left);
});

test("a tile that remounts mid flight picks the emoji up where it was, and one that mounts late draws none", () => {
  const half = reactionFlight({ id: "a", at: 1000 }, big, 1000 + CALL_REACTION_FLOAT_MS / 2)!;
  expect(half.progress).toBeCloseTo(0.5);
  expect(half.msLeft).toBe(CALL_REACTION_FLOAT_MS / 2);
  expect(reactionFlight({ id: "a", at: 1000 }, big, 1000 + CALL_REACTION_FLOAT_MS)).toBeNull();
  // A tile not laid out yet has nowhere to draw.
  expect(reactionFlight({ id: "a", at: 1000 }, { width: 0, height: 0 }, 1000)).toBeNull();
});

test("a reaction's lane is clear of the face in the middle of the tile", () => {
  for (let i = 0; i < 200; i++) {
    const f = reactionFlight({ id: `r${i}`, at: 0 }, big, 0)!;
    const centre = f.left + f.size / 2;
    expect(Math.abs(centre - big.width / 2)).toBeGreaterThan(big.width * 0.12);
  }
});

test("what is said aloud: once a run, and nothing from before the screen opened", () => {
  const clap = (at: number, identity = "u-maya") => ({ identity, emoji: "👏", at });
  expect(shouldAnnounceReaction(clap(100), null, 50)).toBe(true);
  // Already on the list when the screen opened.
  expect(shouldAnnounceReaction(clap(40), null, 50)).toBe(false);
  // The same person's applause is said once, then again after a pause.
  expect(shouldAnnounceReaction(clap(600), clap(100), 50)).toBe(false);
  expect(shouldAnnounceReaction(clap(100 + CALL_REACTION_BADGE_MS), clap(100), 50)).toBe(true);
  // Somebody else's is its own.
  expect(shouldAnnounceReaction(clap(600, "u-jon"), clap(100), 50)).toBe(true);
  // An older one becoming "last" is never said again.
  expect(shouldAnnounceReaction(clap(80, "u-jon"), clap(100), 50)).toBe(false);
});

test("a badge's stay runs from the reaction it shows", () => {
  expect(badgeLife(1000, 1000)).toEqual({ progress: 0, msLeft: CALL_REACTION_BADGE_MS });
  expect(badgeLife(1000, 1000 + CALL_REACTION_BADGE_MS * 2)).toEqual({ progress: 1, msLeft: 0 });
});

test("seven controls fit across every phone with a thumb's worth each", () => {
  for (const width of [320, 375, 393, 430]) {
    const size = callControlSize(width);
    expect(size).toBeGreaterThanOrEqual(34);
    expect((size + 8) * CALL_CONTROL_SLOTS).toBeLessThanOrEqual(width - 24);
  }
  expect(callControlSize(1024)).toBe(54);
});
