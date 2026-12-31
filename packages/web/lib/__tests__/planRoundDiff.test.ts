import { describe, expect, test } from "bun:test";
import { diffPlanRounds, placeEarlierNote, planUnits } from "../planRoundDiff";

const plan = (...blocks: string[]) => blocks.join("\n\n");
const marks = (a: string, b: string) => diffPlanRounds(a, b).diff.units.map((u) => u.mark);
/** The processor time `run` takes, in milliseconds: a loaded machine slows the clock on the wall and leaves this one nearly alone. */
const cpuMs = <T>(run: () => T): { value: T; ms: number } => {
  const c0 = process.cpuUsage();
  const value = run();
  const u = process.cpuUsage(c0);
  return { value, ms: (u.user + u.system) / 1000 };
};

describe("planUnits", () => {
  test("numbers a list by item and a table as one block, as the page does", () => {
    const units = planUnits(plan("# Title", "- one\n- two\n  - nested", "| a | b |\n| - | - |\n| 1 | 2 |", "```ts\nlet x = 1\n```", "closing"));
    expect(units.map((u) => [u.kind, u.text])).toEqual([
      ["heading", "Title"], ["item", "one"], ["item", "two nested"], ["table", "a | b 1 | 2"], ["code", "let x = 1"], ["para", "closing"],
    ]);
  });
  test("drops the marks and keeps the words", () => {
    expect(planUnits("a **bold** and `code` and [a link](http://x.test) ![pic](p.png) end")[0].text).toBe("a bold and code and a link end");
  });
  test("an empty round has no units", () => {
    expect(planUnits("")).toEqual([]);
    const { diff } = diffPlanRounds("", plan("# A", "b"));
    expect(diff.units.map((u) => u.mark)).toEqual(["added", "added"]);
    expect(diff.removed).toEqual([]);
  });
});

describe("diffPlanRounds", () => {
  test("the same text is the same, unit for unit", () => {
    const text = plan("# A", "- x\n- y", "tail");
    const { diff } = diffPlanRounds(text, text);
    expect(diff.same).toBe(true);
    expect(diff.units.every((u) => u.mark === "same")).toBe(true);
    expect(diff.counts).toEqual({ added: 0, changed: 0, removed: 0 });
  });
  test("a new block is added and a block that is gone stays where it was", () => {
    const { diff, was } = diffPlanRounds(plan("# A", "keep me", "drop this one entirely"), plan("# A", "a brand new idea about caching", "keep me"));
    expect(diff.units.map((u) => u.mark)).toEqual(["same", "added", "same"]);
    expect(diff.removed).toEqual([{ before: 3, old: 2 }]);
    expect(was[2].text).toBe("drop this one entirely");
    expect(diff.counts).toEqual({ added: 1, changed: 0, removed: 1 });
  });
  test("an edited block is changed and the changed words are named", () => {
    const { diff } = diffPlanRounds(plan("# A", "we will ship the beta on Monday to everyone"), plan("# A", "we will ship the beta on Friday to everyone"));
    const u = diff.units[1];
    expect(u.mark).toBe("changed");
    expect(u.was).toBe(1);
    expect(u.words).toEqual([{ start: 25, end: 31, was: "Monday" }]);
  });
  test("words that are gone are marked where they stood", () => {
    const { diff } = diffPlanRounds("we ship the very first beta soon", "we ship the first beta soon");
    expect(diff.units[0].words).toEqual([{ start: 12, end: 12, was: "very " }]);
  });
  test("a moved block is gone from its old place and new in its new one", () => {
    const { diff } = diffPlanRounds(plan("first block here", "second block of text", "third block more"), plan("second block of text", "third block more", "first block here"));
    expect(diff.units.map((u) => u.mark)).toEqual(["same", "same", "added"]);
    expect(diff.removed).toEqual([{ before: 0, old: 0 }]);
  });
  test("a split block keeps the half that reads as it and adds the other", () => {
    const { diff } = diffPlanRounds(plan("We add the cache layer and then we migrate every reader to it"), plan("We add the cache layer", "Then we migrate every reader to it"));
    expect(diff.units.map((u) => u.mark).sort()).toEqual(["added", "changed"]);
    expect(diff.removed).toEqual([]);
  });
  test("a merged block takes the unit that reads as it and the other is gone", () => {
    const { diff } = diffPlanRounds(plan("We add the cache layer", "Zebra crossing outline"), plan("We add the cache layer today"));
    expect(diff.units[0].mark).toBe("changed");
    expect(diff.removed).toEqual([{ before: 1, old: 1 }]);
  });
  test("a repeated block is matched in order", () => {
    expect(marks(plan("Run the tests", "Ship it", "Run the tests"), plan("Run the tests", "Ship it", "Run the tests", "Run the tests"))).toEqual(["same", "same", "same", "added"]);
  });
  test("a table is one block whose changed cells are named, and a list item is compared on its own", () => {
    const a = plan("| name | n |\n| - | - |\n| a | 1 |\n| b | 2 |", "- one\n- two\n- three");
    const b = plan("| name | n |\n| - | - |\n| a | 1 |\n| b | 3 |\n| c | 4 |", "- one\n- three");
    const { diff, was } = diffPlanRounds(a, b);
    expect(diff.units.map((u) => u.mark)).toEqual(["changed", "same", "same"]);
    expect(diff.removed.map((r) => was[r.old].text)).toEqual(["two"]);
    expect(diff.units[0].words).toEqual([{ start: 19, end: 26, was: "2" }]);
  });
  test("a code block that changed is changed, and a heading that only changed depth is too", () => {
    const { diff } = diffPlanRounds(plan("## Setup", "```sh\nnpm install\nnpm test\n```"), plan("### Setup", "```sh\nnpm ci\nnpm test\n```"));
    expect(diff.units.map((u) => u.mark)).toEqual(["changed", "changed"]);
    expect(diff.units[0].words).toBeUndefined();
    expect(diff.units[1].words?.length).toBeGreaterThan(0);
  });
  test("a rewrite beyond the edit limit reads as new and gone, never as a freeze", () => {
    const a = Array.from({ length: 4000 }, (_, i) => `old block number ${i} with words`).join("\n\n");
    const b = Array.from({ length: 4000 }, (_, i) => `fresh ${i} entirely other text`).join("\n\n");
    // 1.0 to 1.7 s of processor time here. Aligning the units with the `diff` package's array diff took 8 to 10 s.
    const { value: { diff }, ms } = cpuMs(() => diffPlanRounds(a, b));
    expect(ms).toBeLessThan(3000);
    expect(diff.coarse).toBe(true);
    expect(diff.units.every((u) => u.mark === "added")).toBe(true);
    expect(diff.removed.length).toBe(4000);
  });
  test("a 200,000 byte plan with a few edits is compared at once", () => {
    const blocks = Array.from({ length: 2500 }, (_, i) => `Step ${i}: do the thing number ${i} carefully and record what happened in the log`);
    const a = blocks.join("\n\n");
    const edited = blocks.slice();
    edited[100] = edited[100].replace("carefully", "slowly"); edited[1200] = `${edited[1200]} and more`; edited.splice(2000, 3);
    expect(a.length).toBeGreaterThan(190_000);
    // 0.5 to 0.7 s of processor time here. Holding every new unit against every old one by similarity, with no alignment first, took 24 s.
    const { value: { diff }, ms } = cpuMs(() => diffPlanRounds(a, edited.join("\n\n")));
    expect(ms).toBeLessThan(1500);
    expect(diff.counts.removed).toBe(3);
    expect(diff.counts.changed).toBe(2);
  });
  test("a unit too long to compare by words is changed as a whole", () => {
    const long = (w: string) => Array.from({ length: 1500 }, (_, i) => `${w}${i}`).join(" ");
    const { diff } = diffPlanRounds(long("a"), long("b"));
    expect(diff.units[0].mark).toBe("changed");
    expect(diff.units[0].words).toBeUndefined();
  });
});

describe("placeEarlierNote", () => {
  const a = plan("# Plan", "We keep the old schema", "Remove the legacy flag");
  const b = plan("# Plan", "We replace the old schema entirely", "Add a new rollout step");
  test("an untouched block, a changed block and a block that is gone", () => {
    const { was, diff } = diffPlanRounds(a, b);
    expect(placeEarlierNote({ quote: "Plan", block_index: 0 }, was, diff)).toMatchObject({ state: "untouched", unit: 0 });
    expect(placeEarlierNote({ quote: "We keep the old schema", block_index: 1 }, was, diff)).toMatchObject({ state: "changed", unit: 1 });
    expect(placeEarlierNote({ quote: "Remove the legacy flag", block_index: 2 }, was, diff)).toMatchObject({ state: "changed", unit: null, old: 2 });
  });
  test("an overview comment and a quote the earlier text lacks have no block", () => {
    const { was, diff } = diffPlanRounds(a, b);
    expect(placeEarlierNote({ quote: "", block_index: -1 }, was, diff).state).toBe("lost");
    expect(placeEarlierNote({ quote: "Words nobody wrote anywhere at all", block_index: 40 }, was, diff).state).toBe("lost");
  });
});
