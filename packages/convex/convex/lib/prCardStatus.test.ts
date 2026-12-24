import { describe, expect, test } from "bun:test";
import { OTHERS_MAX, cardStatus, sameCardStatus } from "./prCardStatus";

const pr = (n: number, over: Record<string, any> = {}): any => ({
  _id: `pr_${n}`, repository: "codecast-sh/codecast", number: n, title: `Change ${n}`, state: "open", updated_at: n * 10, shepherd_state: "review_pending", ...over,
});

describe("cardStatus", () => {
  test("the newest open pull request is the card's own, as ever, and the other open ones follow it newest first", () => {
    const status = cardStatus([pr(1), pr(3), pr(2)], 5)!;
    expect(status).toMatchObject({ pr_id: "pr_3", number: 3, state: "review_pending", at: 5 });
    expect(status.others?.map((o) => o.number)).toEqual([2, 1]);
    expect(status.others![0]).toEqual({ pr_id: "pr_2", repository: "codecast-sh/codecast", number: 2, title: "Change 2", state: "review_pending" });
  });

  test("one pull request has no others, and the field is left out so the row stays light", () => {
    const status = cardStatus([pr(1)], 5)!;
    expect(status).not.toHaveProperty("others");
  });

  test("a merged or closed pull request is never one of the others, and an open one still outranks it", () => {
    const status = cardStatus([pr(9, { state: "merged", shepherd_state: "merged", updated_at: 999 }), pr(1), pr(2, { state: "closed" })], 5)!;
    expect(status.number).toBe(1);
    expect(status).not.toHaveProperty("others");
    expect(cardStatus([pr(9, { state: "merged", shepherd_state: "merged" })], 5)!.number).toBe(9);
  });

  test("no pull request is no status", () => {
    expect(cardStatus([], 5)).toBeNull();
  });

  test("at most twenty others", () => {
    const prs = Array.from({ length: 40 }, (_, i) => pr(i + 1));
    const status = cardStatus(prs, 5)!;
    expect(status.number).toBe(40);
    expect(status.others).toHaveLength(OTHERS_MAX);
    expect(status.others![0].number).toBe(39);
    expect(status.others![OTHERS_MAX - 1].number).toBe(20);
  });
});

describe("sameCardStatus", () => {
  const base = () => cardStatus([pr(1), pr(2), pr(3)], 5)!;
  test("only what the card shows is a change: the time alone is not", () => {
    expect(sameCardStatus(base(), { ...base(), at: 99 })).toBe(true);
    expect(sameCardStatus(undefined, base())).toBe(false);
  });
  test("an other that changed state, title or went away is a change", () => {
    const prs = [pr(1), pr(2), pr(3)];
    expect(sameCardStatus(base(), cardStatus([pr(1), pr(2, { shepherd_state: "ci_red" }), pr(3)], 6)!)).toBe(false);
    expect(sameCardStatus(base(), cardStatus([pr(1), pr(2, { title: "Renamed" }), pr(3)], 6)!)).toBe(false);
    expect(sameCardStatus(base(), cardStatus([pr(1), pr(2, { state: "merged" }), pr(3)], 6)!)).toBe(false);
    expect(sameCardStatus(base(), cardStatus(prs.slice(1), 6)!)).toBe(false);
  });
});
