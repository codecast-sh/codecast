import { describe, expect, test } from "bun:test";
import { LOOK_STALE_MS } from "@codecast/shared/contracts/watchedPr";
import { chooseCardPrs, prFaceKey, prNeed } from "../prCardChoice";
import type { LinkedPr } from "../sessionPullRequests";

const line = (n: number, state = "open") => ({ pr_id: `p${n}`, repository: "acme/web", number: n, state });
const status = (primary: string, ...others: [number, string][]) => ({ ...line(1, primary), others: others.map(([n, s]) => line(n, s)) });
const linked = (n: number, state: LinkedPr["state"] = "open", ci: LinkedPr["ci"] = null): LinkedPr => ({ id: `p${n}`, repository: "acme/web", number: n, state, ci, tier: "observed" });
const numbers = (prs: { all: readonly LinkedPr[] }) => prs.all.map((p) => p.number);

describe("which pull request a card draws", () => {
  test("every rank, from what the author must fix to what is over", () => {
    const ranked = ["ci_red", "changes_requested", "conflicts", "behind", "review_pending", "ci_pending", "approved", "ready", "draft", "merged", "closed"];
    const needs = ranked.map((word) => prNeed({ ...linked(1), face: word }));
    expect(needs).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 3, 4, 4]);
  });
  test("a watched pull request gh cannot read until the person signs in leads over a red one, and a rate limit does not", () => {
    const watched = (problem: any): LinkedPr => ({ ...linked(2, "open"), face: "review_pending", watch: { looked_at: Date.now(), ...(problem ? { problem } : {}) } });
    const red = { ...linked(1), face: "ci_red" };
    for (const problem of ["signed_out", "no_access"]) {
      expect(prNeed(watched(problem))).toBe(-1);
      expect(chooseCardPrs(null, [red, watched(problem)]).lead?.number).toBe(2);
    }
    for (const problem of ["rate_limited", "not_found", undefined]) {
      expect(prNeed(watched(problem))).toBe(1);
      expect(chooseCardPrs(null, [red, watched(problem)]).lead?.number).toBe(1);
    }
  });
  test("a problem nobody repeated for half an hour is a machine gone off: the pull request no longer leads the card over a red one", () => {
    const at = Date.now();
    const said = (ago: number): LinkedPr => ({ ...linked(2, "open"), face: "review_pending", watch: { looked_at: at - ago, problem: "signed_out", problem_at: at - ago } });
    const red = { ...linked(1), face: "ci_red" };
    expect(prNeed(said(60_000), at)).toBe(-1);
    expect(prNeed(said(LOOK_STALE_MS + 60_000), at)).toBe(1);
    expect(chooseCardPrs(null, [red, said(LOOK_STALE_MS + 60_000)]).lead?.number).toBe(1);
    expect(chooseCardPrs(null, [red, said(60_000)]).lead?.number).toBe(2);
  });
  test("a word nobody knows is plain open", () => {
    expect(prNeed({ ...linked(1), face: "weird" })).toBe(2);
  });
  test("failing, changes requested or a conflict lead, wherever they stand in the server's order", () => {
    for (const bad of ["ci_red", "changes_requested", "conflicts"]) {
      const prs = chooseCardPrs(status("approved", [2, "review_pending"], [3, bad], [4, "draft"]), []);
      expect(prs.lead?.number).toBe(3);
      expect(numbers(prs)).toEqual([3, 2, 1, 4]);
    }
  });
  test("then what waits on somebody, then open, then draft, then settled", () => {
    const prs = chooseCardPrs(status("merged", [2, "draft"], [3, "approved"], [4, "ci_pending"], [5, "closed"]), []);
    expect(numbers(prs)).toEqual([4, 3, 2, 1, 5]);
  });
  test("equal need keeps the server's primary first, then the order the others and the linked ones came in", () => {
    const prs = chooseCardPrs(status("ci_red", [2, "ci_red"], [3, "ci_red"]), [linked(9, "open", "failure"), linked(8, "open", "failure")]);
    expect(numbers(prs)).toEqual([1, 2, 3, 9, 8]);
    expect(prs.lead?.number).toBe(1);
  });
  test("a linked pull request with failing checks is as much in need as a shepherded one, a passing one is plain open", () => {
    expect(prFaceKey(linked(2, "open", "failure"))).toBe("ci_red");
    expect(prFaceKey(linked(2, "open", "pending"))).toBe("ci_pending");
    expect(prFaceKey(linked(2, "open", "success"))).toBe("open");
    expect(chooseCardPrs(status("approved"), [linked(2, "open", "failure")]).lead?.number).toBe(2);
  });
  test("one is drawn, the rest are counted, and the list holds all of them, the drawn one too", () => {
    const prs = chooseCardPrs(status("approved", [2, "ci_red"], [3, "draft"]), [linked(4), linked(5)]);
    expect(prs.lead?.number).toBe(2);
    expect(prs.more).toBe(4);
    expect(prs.all.length).toBe(5);
    expect(prs.all[0]).toBe(prs.lead!);
  });
  test("a pull request in both the others and the linked ones is counted once", () => {
    const prs = chooseCardPrs(status("open", [2, "open"]), [linked(2), linked(1)]);
    expect(numbers(prs)).toEqual([1, 2]);
    expect(prs.more).toBe(1);
  });
  test("a ship chip speaks for the session's own pull request: it is neither drawn nor counted again, its linked copy neither", () => {
    const prs = chooseCardPrs(status("ci_red", [2, "review_pending"]), [linked(1), linked(3)], true);
    expect(numbers(prs)).toEqual([2, 3]);
    expect(prs.lead?.number).toBe(2);
  });
  test("no pull requests: nothing to draw and nothing to count", () => {
    const prs = chooseCardPrs(null, []);
    expect(prs).toEqual({ lead: null, all: [], more: 0 });
  });
  test("a session with one pull request draws it and counts none", () => {
    const prs = chooseCardPrs(status("ci_red"), []);
    expect(prs.lead?.number).toBe(1);
    expect(prs.more).toBe(0);
  });
});
