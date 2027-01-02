import { describe, expect, it } from "bun:test";
import { planAnswerRefusal, planCardOptions, planCardRoute, planReviewHref, planReviewOf, type PlanReviewRow } from "../planReview";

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
    expect(planReviewOf([row("a", 1, "withdrawn")], "p1")?.standing).toBe("withdrawn");
    expect(planReviewOf([row("a", 1, "dismissed")], "p1")?.standing).toBe("dismissed");
  });

  it("says a waiting card's session ended before anyone presses, and an answered card stays answered", () => {
    expect(planReviewOf([{ ...row("a", 1, "pending"), asker_ended: true }], "p1")?.standing).toBe("ended");
    expect(planReviewOf([{ ...row("a", 1, "answered", 0), asker_ended: true }], "p1")?.standing).toBe("approved");
  });

  it("reads the server's own rule for a session that cannot take the answer, not the queue's word for a closed one", () => {
    // A session a person closed is out of the queue (asker_ended) but alive: the buttons stay. One that ended or was killed says so.
    expect(planReviewOf([{ ...row("a", 1, "pending"), asker_ended: true, asker_gone: false }], "p1")?.standing).toBe("waiting");
    expect(planReviewOf([{ ...row("a", 1, "pending"), asker_ended: true, asker_gone: true }], "p1")?.standing).toBe("ended");
    expect(planReviewOf([{ ...row("a", 1, "pending"), asker_gone: true }], "p1")?.standing).toBe("ended");
    expect(planReviewOf([{ ...row("a", 1, "pending"), asker_gone: false }], "p1")?.standing).toBe("waiting");
  });

  it("keeps the agent's own words for a card it took back", () => {
    expect(planReviewOf([{ ...row("a", 1, "withdrawn"), withdrawn_reason: "the plan moved to the new spec" }], "p1")?.row.withdrawn_reason).toBe("the plan moved to the new spec");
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

describe("the card's one option", () => {
  it("is Open, and goes to the plan's page", () => {
    expect(planCardOptions("p1", "Open")).toEqual([{ label: "Open", description: undefined, index: 0 }]);
    expect(planCardRoute("p1")).toBe("/plans/p1");
  });

  it("is nothing for a decision that is not a plan review", () => {
    expect(planCardOptions(null, "Open")).toBeNull();
    expect(planCardRoute(null)).toBeNull();
  });
});

describe("planReviewHref", () => {
  it("opens the plan's page", () => expect(planReviewHref("p1")).toBe("/plans/p1"));
});
