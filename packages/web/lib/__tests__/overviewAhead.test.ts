// Which overviews a window reads before their sessions are opened, and what an answer says of the ones it holds.
import { describe, expect, test } from "bun:test";
import { AHEAD_BATCH, AHEAD_ROWS, overviewsToFetch, readAgainst, type AheadHeld } from "../overviewAhead";

const MIN = 60_000;
const held = (rows: Record<string, Partial<AheadHeld> & { count: number }>) => new Map(Object.entries(rows).map(([id, h]) => [id, { since: 0, readAt: 0, ...h }]));

/** Rounds every 45 seconds on a session that stopped at 12 messages with 10 covered, until its rewrite lands: when it was read, and each read. */
function follow(landsAt: number, rounds: (now: number) => boolean = () => true, until = 90 * MIN) {
  const seen = held({ s: { count: 12, covers: 10 } });
  const reads: number[] = [];
  for (let now = 45_000; now <= until; now += 45_000) {
    if (!rounds(now) || !overviewsToFetch([{ id: "s", count: 12 }], seen, now).length) continue;
    reads.push(now);
    seen.set("s", { ...seen.get("s")!, readAt: now, covers: now >= landsAt ? 12 : 10 });
  }
  return { reads, got: seen.get("s")!.covers === 12 ? reads.at(-1)! : null };
}

describe("overviewsToFetch", () => {
  test("those never read and those that moved in inbox order, then those whose overview is still behind", () => {
    const sessions = [{ id: "behind", count: 7 }, { id: "new", count: 3 }, { id: "caught-up", count: 5 }, { id: "moved", count: 9 }, { id: "empty", count: 0 }];
    expect(overviewsToFetch(sessions, held({ "caught-up": { count: 5, covers: 5 }, moved: { count: 8, covers: 8 }, behind: { count: 7, covers: 4 } }), MIN)).toEqual(["new", "moved", "behind"]);
  });
  test("a quick follow-up's overview, due four minutes after the last write, is read within a round of landing", () => {
    const landsAt = 5 * MIN + 20_000;
    expect(follow(landsAt).got! - landsAt).toBeLessThanOrEqual(45_000);
  });
  test("one held up by the write before it is still read, within minutes", () => {
    const landsAt = 26 * MIN;
    expect(follow(landsAt).got! - landsAt).toBeLessThanOrEqual(4 * MIN);
  });
  test("one that never comes is given up on until the session moves", () => {
    const { reads, got } = follow(Infinity);
    expect(got).toBeNull();
    expect(reads.length).toBeLessThanOrEqual(20);
    expect(overviewsToFetch([{ id: "s", count: 13 }], held({ s: { count: 12, covers: 10, readAt: 31 * MIN } }), 90 * MIN)).toEqual(["s"]);
  });
  test("a window hidden through the whole wait looks once when it is back", () => {
    expect(follow(5 * MIN, (now) => now < 2 * MIN || now > 80 * MIN).got).toBeGreaterThan(80 * MIN);
  });
  test("a round is held to its size, and the rest of the top rows come in the next, ahead of those still waiting", () => {
    const sessions = Array.from({ length: AHEAD_ROWS + 20 }, (_, i) => ({ id: `s${i}`, count: 2 }));
    const first = overviewsToFetch(sessions, held({}), 0);
    expect(first).toHaveLength(AHEAD_BATCH);
    const next = overviewsToFetch(sessions, held(Object.fromEntries(first.map((id) => [id, { count: 2, covers: 1 }]))), 45_000);
    expect(next[0]).toBe(`s${AHEAD_BATCH}`);
    expect(next.at(-1)).toBe(`s${AHEAD_ROWS - 1}`);
  });
});

test("an answer without a session drops the overview held for it, unless a newer one came meanwhile", () => {
  const [a, b, c] = [{}, {}, {}];
  const answer = readAgainst(["a", "b", "c", "none"], [{ conversation_id: "c" }], { a, b, c }, { a, b: {}, c: {} });
  expect(answer).toEqual({ store: [], gone: ["a"] });
});
