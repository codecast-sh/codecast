import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { MessageRecovery } from "../messageRecovery";

afterEach(() => { setSystemTime(); });

describe("what the recovery poll remembers", () => {
  test("rows ahead of the count are a delete only after ten ticks in a row, and then once", () => {
    const r = new MessageRecovery();
    const ticks = (n: number, id = "a") => Array.from({ length: n }, () => r.staysAhead(id)).filter(Boolean).length;
    expect(ticks(9)).toBe(0);
    r.look("a", 5, 5); // the count caught up
    expect(ticks(9)).toBe(0);
    expect(ticks(1)).toBe(1);
    expect(ticks(9)).toBe(0);
    expect(ticks(9, "b")).toBe(0); // another conversation starts over
  });

  test("a failed read of the newest page is due again after 2, 4, 8 ... 30 s, and not at all once one worked", () => {
    const r = new MessageRecovery();
    const waits = [2, 4, 8, 16, 30, 30].map((s) => {
      setSystemTime(1_000_000);
      r.readFailed("a");
      setSystemTime(1_000_000 + s * 1000 - 1);
      const early = r.newestDue("a", null);
      setSystemTime(1_000_000 + s * 1000);
      return [early, r.newestDue("a", null)];
    });
    expect(waits).toEqual(waits.map(() => [false, true]));
    expect(r.newestDue("b", null)).toBe(false);
    r.readDone("a");
    expect(r.newestDue("a", null)).toBe(false);
  });

  test("an empty window whose rows were dropped reads the newest page at once", () => {
    const r = new MessageRecovery();
    expect(r.newestDue("a", r.look("a", 3, 3))).toBe(false); // the first look has nothing before it
    expect(r.newestDue("a", r.look("a", 3, 0))).toBe(true);
    expect(r.newestDue("b", r.look("b", 3, 0))).toBe(false); // what another conversation held says nothing
  });

  test("a count that rose by more than the rows that came in says how many are missing, once per count", () => {
    const r = new MessageRecovery();
    r.look("a", 10, 4);
    const before = r.look("a", 13, 4);
    expect(r.unexplained("a", 13, before, 5)).toBe(2);
    expect(r.unexplained("a", 13, before, 5)).toBe(0);
    expect(r.unexplained("a", 13, before, 7)).toBe(0); // every one of them came in
    expect(r.unexplained("b", 100, null, 20)).toBe(0); // a long thread opened on its tail
  });
});
