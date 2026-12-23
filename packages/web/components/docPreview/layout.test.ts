import { describe, expect, test } from "bun:test";
import { PIECE, startsFor } from "./layout";

describe("startsFor", () => {
  test("parts that fit what is left of a piece are drawn whole", () => {
    expect(startsFor(0, [100, 100, 100])).toEqual(["whole", "whole", "whole"]);
    expect(startsFor(PIECE - 10, [10])).toEqual(["whole"]);
  });

  test("a heavy part that comes first takes the commit, and the parts after it wait", () => {
    expect(startsFor(0, [PIECE * 50, 10, PIECE * 2])).toEqual(["first", "zero", "zero"]);
  });

  test("a part that does not fit what the others left starts from nothing, unless at least half is free", () => {
    expect(startsFor(0, [300, 300, 300])).toEqual(["whole", "zero", "zero"]);
    expect(startsFor(0, [150, 300])).toEqual(["whole", "first"]);
    expect(startsFor(PIECE / 2 + 1, [PIECE])).toEqual(["zero"]);
  });

  test("parts that sit side by side share the budget they are given", () => {
    expect(startsFor(0, [300, 300, 300], 2_000)).toEqual(["whole", "whole", "whole"]);
    expect(startsFor(0, [900, 900, 900], 2_000)).toEqual(["whole", "whole", "zero"]);
    expect(startsFor(0, [900, 5_000, 5], 2_000)).toEqual(["whole", "first", "zero"]);
    // Half of 700 is free after 300, so a heavy part takes the commit there, where a budget of a piece would leave it nothing.
    expect(startsFor(300, [5_000], 700)).toEqual(["first"]);
    expect(startsFor(300, [5_000])).toEqual(["zero"]);
  });

  test("a heavy part still takes the commit when half of it is free", () => {
    expect(startsFor(PIECE / 2, [PIECE * 3])).toEqual(["first"]);
  });
});
