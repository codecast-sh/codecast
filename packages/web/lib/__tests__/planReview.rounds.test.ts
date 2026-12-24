import { describe, expect, it } from "bun:test";
import { planAnswerRefusal, planReviewHref, planReviewOf, type PlanReviewRow } from "../planReview";

const row = (id: string, round: number, status: string, answer_index?: number, plan = "p1"): PlanReviewRow => ({ _id: id, status, answer_index, conversation_id: "c1", plan_review: { plan_id: plan, round, hash: `h${round}` } });

describe("planReviewOf", () => {
  it("takes the newest round of the plan and no other plan's", () => {
    const v = planReviewOf([row("a", 1, "answered", 1), row("b", 2, "pending"), row("c", 9, "pending", undefined, "p2")], "p1");
    expect(v).toMatchObject({ round: 2, hash: "h2", standing: "waiting" });
    expect(v?.row._id).toBe("b");
  });

  it("reads the standing from the card", () => {
    expect(planReviewOf([row("a", 1, "answered", 0)], "p1")?.standing).toBe("approved");
    expect(planReviewOf([row("a", 1, "answered", 1)], "p1")?.standing).toBe("changes");
    expect(planReviewOf([row("a", 1, "withdrawn")], "p1")?.standing).toBe("gone");
    expect(planReviewOf([row("a", 1, "dismissed")], "p1")?.standing).toBe("gone");
  });

  it("is null for a plan nobody asked to review and for a plain decision", () => {
    expect(planReviewOf([{ _id: "x", status: "pending" }], "p1")).toBeNull();
    expect(planReviewOf([], "p1")).toBeNull();
  });
});

describe("planAnswerRefusal", () => {
  it("names the four refusals and ignores the rest", () => {
    expect(planAnswerRefusal({ refused: "superseded", round: 3, error: "Round 3 replaced this one" })).toEqual({ refused: "superseded", round: 3, error: "Round 3 replaced this one" });
    expect(planAnswerRefusal({ refused: "stale" })?.refused).toBe("stale");
    expect(planAnswerRefusal({ refused: "no_notes" })?.refused).toBe("no_notes");
    expect(planAnswerRefusal({ refused: "gone" })?.refused).toBe("gone");
    expect(planAnswerRefusal({ ok: true })).toBeNull();
    expect(planAnswerRefusal({ already_resolved: true })).toBeNull();
    expect(planAnswerRefusal(undefined)).toBeNull();
  });
});

describe("planReviewHref", () => {
  it("opens the plan's page", () => expect(planReviewHref("p1")).toBe("/plans/p1"));
});
