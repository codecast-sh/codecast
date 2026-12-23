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

  test("a heavy part still takes the commit when half of it is free", () => {
    expect(startsFor(PIECE / 2, [PIECE * 3])).toEqual(["first"]);
  });
});
