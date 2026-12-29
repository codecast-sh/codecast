// Which overviews a window reads before their sessions are opened.
import { describe, expect, test } from "bun:test";
import { AHEAD_BATCH, AHEAD_ROWS, overviewsToFetch, type AheadHeld } from "../overviewAhead";

const held = (rows: Record<string, AheadHeld>) => new Map(Object.entries(rows));

describe("overviewsToFetch", () => {
  test("in inbox order: those never read, those that moved, and those whose overview is still behind", () => {
    const sessions = [{ id: "new", count: 3 }, { id: "caught-up", count: 5 }, { id: "moved", count: 9 }, { id: "behind", count: 7 }, { id: "empty", count: 0 }];
    expect(overviewsToFetch(sessions, held({ "caught-up": { count: 5, covers: 5, tries: 1 }, moved: { count: 8, covers: 8, tries: 1 }, behind: { count: 7, covers: 4, tries: 2 } }))).toEqual(["new", "moved", "behind"]);
  });
  test("one whose overview never comes is given up on until it moves", () => {
    const given = held({ a: { count: 7, tries: 6 } });
    expect(overviewsToFetch([{ id: "a", count: 7 }], given)).toEqual([]);
    expect(overviewsToFetch([{ id: "a", count: 8 }], given)).toEqual(["a"]);
  });
  test("a round is held to its size, and the rest of the top rows come in the next", () => {
    const sessions = Array.from({ length: AHEAD_ROWS + 20 }, (_, i) => ({ id: `s${i}`, count: 1 }));
    const first = overviewsToFetch(sessions, held({}));
    expect(first).toHaveLength(AHEAD_BATCH);
    const next = overviewsToFetch(sessions, new Map(first.map((id) => [id, { count: 1, covers: 1, tries: 1 }])));
    expect(next[0]).toBe(`s${AHEAD_BATCH}`);
    expect(next.at(-1)).toBe(`s${AHEAD_ROWS - 1}`);
  });
});
