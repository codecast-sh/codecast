// Which overviews a window reads before their sessions are opened, and what an answer says of the ones it holds.
import { describe, expect, test } from "bun:test";
import { AHEAD_BATCH, ASK_AGAIN_MS, overviewsToFetch, readAgainst, type AheadHeld } from "../overviewAhead";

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
  test("every session of a long inbox is read, a round at a time, though the top of it never stands still", () => {
    const seen = held({});
    for (let round = 0; round < 15; round++) {
      // The first round's worth moves between every two rounds.
      const sessions = Array.from({ length: 500 }, (_, i) => ({ id: `s${i}`, count: i < AHEAD_BATCH ? round + 1 : 2 }));
      const ids = overviewsToFetch(sessions, seen, round * 45_000);
      expect(ids).toHaveLength(AHEAD_BATCH);
      for (const id of ids) seen.set(id, { count: sessions[Number(id.slice(1))].count, since: round * 45_000, readAt: round * 45_000, covers: 1 });
    }
    expect(seen.size).toBe(500);
  });
  test("a session waiting for its first overview gets its turn beside a full round of ones that keep moving", () => {
    const seen = held({});
    let reads = 0;
    for (let round = 0; round < 8; round++) {
      const now = (round + 1) * 45_000;
      const sessions = [...Array.from({ length: AHEAD_BATCH }, (_, i) => ({ id: `s${i}`, count: round + 1 })), { id: "waits", count: 2 }];
      for (const id of overviewsToFetch(sessions, seen, now)) {
        if (id === "waits") reads++;
        seen.set(id, { count: sessions.find((s) => s.id === id)!.count, since: seen.get(id)?.since ?? now, readAt: now, asked: now });
      }
    }
    expect(reads).toBeGreaterThanOrEqual(3);
  });
  test("one that still has no overview is read again in an hour; one that has an older one is not", () => {
    const sessions = [{ id: "none", count: 2 }, { id: "older", count: 2 }];
    const seen = held({ none: { count: 2, asked: 1, readAt: 31 * MIN }, older: { count: 2, covers: 1, readAt: 31 * MIN } });
    expect(overviewsToFetch(sessions, seen, 59 * MIN)).toEqual([]);
    expect(overviewsToFetch(sessions, seen, 1 + ASK_AGAIN_MS)).toEqual(["none"]);
  });
});

test("an answer without a session drops the overview held for it, unless a newer one came meanwhile", () => {
  const [a, b, c] = [{}, {}, {}];
  const answer = readAgainst(["a", "b", "c", "none"], [{ conversation_id: "c" }], { a, b, c }, { a, b: {}, c: {} });
  expect(answer).toEqual({ store: [], gone: ["a"] });
});
