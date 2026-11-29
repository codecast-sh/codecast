import { describe, expect, test } from "bun:test";
import { frequentProjectChips } from "./recentProjectPaths";

// ct-103516: the resting chip row ranked folders by all-time session count only,
// so a folder the person worked in most recently, but only a few times, sat
// behind "other" and then "N more folders" — they had to paste its full path.
describe("frequentProjectChips counts recency, not only total use", () => {
  const DAY = 86_400_000;
  const now = 100 * DAY;
  const projects = [
    { path: "/dev/old-heavy-a", count: 40, lastActive: now - 60 * DAY },
    { path: "/dev/old-heavy-b", count: 30, lastActive: now - 45 * DAY },
    { path: "/dev/old-heavy-c", count: 25, lastActive: now - 30 * DAY },
    { path: "/dev/old-heavy-d", count: 20, lastActive: now - 20 * DAY },
    { path: "/dev/working-on-today", count: 2, lastActive: now - 60_000 },
    { path: "/roots/unused", count: 0, lastActive: 0, suggested: true },
  ];

  test("the folder used most recently is on the resting row", () => {
    const chips = frequentProjectChips(projects).map((p) => p.path);
    expect(chips).toContain("/dev/working-on-today");
    expect(chips.length).toBeLessThanOrEqual(4);
    expect(chips).not.toContain("/roots/unused");
  });
});
