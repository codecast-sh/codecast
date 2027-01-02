import { describe, expect, test } from "bun:test";
import { foldShepherdState } from "./prRefs";
import { shepherdNeed } from "./shepherdNeed";

describe("shepherdNeed", () => {
  test("what breaks, then what waits, then open, then draft, then what is over", () => {
    const order = ["ci_red", "changes_requested", "conflicts", "behind", "review_pending", "ci_pending", "approved", "ready", "draft", "merged", "closed"];
    expect(order.map(shepherdNeed)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 3, 4, 4]);
  });
  test("a word nobody knows, or none, is plain open", () => {
    expect(shepherdNeed("weird")).toBe(2);
    expect(shepherdNeed(undefined)).toBe(2);
    expect(shepherdNeed("open")).toBe(2);
  });
  test("every state the fold can name has a place", () => {
    const folded = [{ mergeable: false }, { behind_by: 2 }, { checks_state: "failure" }, { review_decision: "changes_requested" }, { checks_state: "pending" }, {}, { review_decision: "approved" }, { review_decision: "other" }].map(foldShepherdState);
    for (const word of folded) expect(shepherdNeed(word)).toBeLessThan(3);
  });
});
