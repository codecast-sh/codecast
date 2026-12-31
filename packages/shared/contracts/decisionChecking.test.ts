import { describe, expect, test } from "bun:test";
import { takesAnswerFrom } from "./decisionChecking";

describe("takesAnswerFrom", () => {
  test("a waiting card takes an answer from whoever the answer paths admit", () => {
    expect(takesAnswerFrom({ status: "pending", asked_user_ids: ["u_samvit"] }, "u_other")).toBe(true);
  });

  // sd-7182: a record reader's stand-down held the card with its readers and locked its own person out.
  test("a card still with its readers takes an answer from the people it asks, and only them", () => {
    const card = { status: "checking", asked_user_ids: ["u_samvit"], user_id: "u_asker" };
    expect(takesAnswerFrom(card, "u_samvit")).toBe(true);
    expect(takesAnswerFrom(card, "u_asker")).toBe(false);
    expect(takesAnswerFrom(card, "u_other")).toBe(false);
    expect(takesAnswerFrom(card, null)).toBe(false);
  });

  test("with no asked set, a card with its readers is its owner's", () => {
    expect(takesAnswerFrom({ status: "checking", user_id: "u_owner" }, "u_owner")).toBe(true);
  });

  test("a settled card takes no answer", () => {
    for (const status of ["answered", "dismissed", "withdrawn"]) expect(takesAnswerFrom({ status, asked_user_ids: ["u_samvit"] }, "u_samvit")).toBe(false);
  });
});
