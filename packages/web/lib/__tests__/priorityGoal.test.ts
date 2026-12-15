// goalParts (lib/priorityList): a priority's goal as the conditions its page lists.
// Run: cd packages/web && bun test lib/__tests__/priorityGoal.test.ts
import { expect, test } from "bun:test";
import { goalParts } from "../priorityList";

test("a goal written in lines lists one condition per line, its bullets dropped", () => {
  expect(goalParts("- Deploys run unwatched\n* Evals run nightly\n\n• A red one says why\n2. Union ships weekly")).toEqual([
    "Deploys run unwatched", "Evals run nightly", "A red one says why", "Union ships weekly",
  ]);
});

test("a goal written as one ;-list lists one condition per clause, the last one's and dropped", () => {
  expect(goalParts("Jason can trace a change; Union runs one set of flows; and a batch goes live in 10 minutes")).toEqual([
    "Jason can trace a change", "Union runs one set of flows", "a batch goes live in 10 minutes",
  ]);
});

test("a goal with no list is one condition, as written", () => {
  expect(goalParts("  Changes deploy with no one watching  ")).toEqual(["Changes deploy with no one watching"]);
  expect(goalParts("Ship it, and then, and only then, measure")).toEqual(["Ship it, and then, and only then, measure"]);
});
