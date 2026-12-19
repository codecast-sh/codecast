// What the "Since you looked" tile draws (recapTileView), one decision for web and phone.
// Run: bun test lib/recapTileView.test.ts
import { describe, expect, test } from "bun:test";
import { messageTime, recapTileView } from "./recapTileView";

const did = { group: "did" as const, text: "ran the tests", message_id: "m1", at: 1 };
const changed = { group: "changed" as const, text: "edited a.ts", message_id: "m2", at: 2 };
const note = (status: "pending" | "ready" | "failed", bullets: Array<typeof did | typeof changed> = []) => ({ status, bullets });

describe("the tile's groups", () => {
  test("a ready note splits its bullets into the two groups", () => {
    const v = recapTileView(note("ready", [did, changed]), 0, true, false);
    expect(v.visible).toBe(true);
    expect(v.did).toEqual([did]);
    expect(v.changed).toEqual([changed]);
    expect(v.body).toBe(true);
    expect(v.skeleton).toBe(false);
  });

  test("a first note with no bullets is a skeleton, whether pending, not asked yet or loading", () => {
    for (const recap of [note("pending"), null, undefined]) {
      const v = recapTileView(recap, 0, true, false);
      expect(v.visible).toBe(true);
      expect(v.skeleton).toBe(true);
      expect(v.body).toBe(true);
    }
  });

  test("old bullets stay while the note is written again, and after a rewrite failed", () => {
    for (const status of ["pending", "failed"] as const) {
      const v = recapTileView(note(status, [did]), 0, true, false);
      expect(v.skeleton).toBe(false);
      expect(v.did).toEqual([did]);
      expect(v.visible).toBe(true);
    }
  });
});

describe("when nothing is drawn", () => {
  test("a note that failed, with nothing waiting, draws nothing", () => {
    expect(recapTileView(note("failed"), 0, true, false).visible).toBe(false);
    expect(recapTileView(note("failed"), 0, false, false).visible).toBe(false);
  });

  test("a failed note keeps the tile for what is waiting, with no skeleton", () => {
    const v = recapTileView(note("failed"), 2, true, false);
    expect(v.visible).toBe(true);
    expect(v.skeleton).toBe(false);
    expect(v.body).toBe(true);
  });

  test("a ready note with no bullets and nothing waiting goes away, unless the header was pressed", () => {
    expect(recapTileView(note("ready"), 0, true, false).visible).toBe(false);
    expect(recapTileView(note("ready"), 0, true, true).visible).toBe(true);
    // Folded, it is the one-line header: the note is not read, so nothing says it is empty.
    expect(recapTileView(note("ready"), 0, false, false).visible).toBe(true);
  });

  test("folded, the body is not drawn however much there is", () => {
    const v = recapTileView(note("ready", [did]), 3, false, false);
    expect(v.visible).toBe(true);
    expect(v.body).toBe(false);
  });
});

describe("the message time", () => {
  const at = new Date(2026, 11, 18, 14, 5).getTime();
  test("the clock for today", () => {
    const label = messageTime(at, "en-US", new Date(2026, 11, 18, 23, 0).getTime());
    expect(label).toBe("2:05 PM");
  });
  test("the day and the clock before today, taken from the `now` it is given", () => {
    expect(messageTime(at, "en-US", new Date(2026, 11, 19, 9, 0).getTime())).toBe("Dec 18, 2:05 PM");
    // The same instant reads as today once `now` is that day.
    expect(messageTime(at, "en-US", at + 1000)).toBe("2:05 PM");
  });
});
