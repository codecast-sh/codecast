import { describe, expect, test } from "bun:test";
import { OTHERS_MAX, cardStatus, sameCardStatus } from "./prCardStatus";

const pr = (n: number, over: Record<string, any> = {}): any => ({
  _id: `pr_${n}`, repository: "codecast-sh/codecast", number: n, title: `Change ${n}`, state: "open", created_at: n, updated_at: n * 10, shepherd_state: "review_pending", ...over,
});

describe("cardStatus", () => {
  test("among pull requests that need the same, the last opened is the card's own, and the other open ones follow it, the last opened first", () => {
    const status = cardStatus([pr(1), pr(3), pr(2)], 5)!;
    expect(status).toMatchObject({ pr_id: "pr_3", number: 3, state: "review_pending", at: 5 });
    expect(status.others?.map((o) => o.number)).toEqual([2, 1]);
    expect(status.others![0]).toEqual({ pr_id: "pr_2", repository: "codecast-sh/codecast", number: 2, title: "Change 2", state: "review_pending" });
  });

  test("activity on another open pull request with no change of state writes nothing", () => {
    const rows = [pr(1), pr(2), pr(3), pr(4)];
    const before = cardStatus(rows, 5)!;
    // A comment, a check run that ends as it was, a push: only updated_at moves, on any of them, the card's own included.
    for (const busy of [1, 2, 3, 4]) {
      const after = cardStatus(rows.map((r) => (r.number === busy ? { ...r, updated_at: 9999 } : r)), 6)!;
      expect(after.number).toBe(before.number);
      expect(after.others?.map((o) => o.number)).toEqual(before.others?.map((o) => o.number));
      expect(sameCardStatus(before, after)).toBe(true);
    }
  });

  test("a check going red moves that pull request to the front, and the old front to the others", () => {
    const rows = [pr(1), pr(2), pr(3)];
    const before = cardStatus(rows, 5)!;
    expect(before.number).toBe(3);
    const after = cardStatus(rows.map((r) => (r.number === 1 ? { ...r, shepherd_state: "ci_red" } : r)), 6)!;
    expect(after).toMatchObject({ number: 1, state: "ci_red" });
    expect(after.others?.map((o) => o.number)).toEqual([3, 2]);
    expect(sameCardStatus(before, after)).toBe(false);
  });

  test("the order is the contract's: what breaks, then what waits, then open, then draft", () => {
    const states = [[1, "approved"], [2, "review_pending"], [3, "changes_requested"], [4, "ready"], [5, "conflicts"], [6, "ci_pending"]] as const;
    const status = cardStatus(states.map(([n, shepherd_state]) => pr(n, { shepherd_state })), 5)!;
    // The card's own is the one that needs most, the last opened among the equal (5 over 3); the others keep the order they were opened in.
    expect(status.number).toBe(5);
    expect(status.others!.map((o) => o.number)).toEqual([6, 4, 3, 2, 1]);
    expect(cardStatus(states.filter(([n]) => n !== 5 && n !== 3).map(([n, shepherd_state]) => pr(n, { shepherd_state })), 5)!.number).toBe(6);
    expect(cardStatus(states.filter(([n]) => n === 1 || n === 4).map(([n, shepherd_state]) => pr(n, { shepherd_state })), 5)!.number).toBe(4);
  });

  test("a draft with nothing to fix says draft and ranks below an open one, and a draft that breaks still leads", () => {
    const quiet = cardStatus([pr(1, { draft: true }), pr(2, { shepherd_state: "approved" })], 5)!;
    expect(quiet).toMatchObject({ number: 2 });
    expect(quiet.others![0]).toMatchObject({ number: 1, state: "draft" });
    const broken = cardStatus([pr(1, { draft: true, shepherd_state: "ci_red" }), pr(2, { shepherd_state: "approved" })], 5)!;
    expect(broken).toMatchObject({ number: 1, state: "ci_red" });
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
    // The update order moves nothing.
    expect(cardStatus(prs.map((p) => (p.number === 1 ? { ...p, updated_at: 9999 } : p)), 5)!.others![0].number).toBe(39);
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

describe("the line of a pull request the owner's own machine watches", () => {
  const app = (n: number) => pr(n, { team_id: "team_1" });
  const watched = (n: number, over: Record<string, any> = {}) => pr(n, { workspace: "user:ada", looked_at: 1_000, ...over });

  test("has no team, so only the session's own person reads it, and says when its machine last looked", () => {
    const status = cardStatus([watched(1), app(2)], 5)!;
    expect(status).toMatchObject({ pr_id: "pr_2", team_id: "team_1" });
    expect(status.others).toEqual([expect.objectContaining({ pr_id: "pr_1", watch: { looked_at: 1_000 } })]);
    expect(status.others![0]).not.toHaveProperty("team_id");
    expect(cardStatus([watched(1, { problem: "signed_out" })], 5)!.watch).toEqual({ looked_at: 1_000, problem: "signed_out" });
    expect(cardStatus([app(2)], 5)!).not.toHaveProperty("watch");
  });

  test("a look or a problem that changes is a change of the card, and one that stays is not", () => {
    const before = cardStatus([watched(1)], 5)!;
    expect(sameCardStatus(before, cardStatus([watched(1)], 6)!)).toBe(true);
    expect(sameCardStatus(before, cardStatus([watched(1, { looked_at: 2_000 })], 6)!)).toBe(false);
    expect(sameCardStatus(before, cardStatus([watched(1, { problem: "no_access" })], 6)!)).toBe(false);
  });
});
