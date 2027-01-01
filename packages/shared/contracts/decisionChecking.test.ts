import { describe, expect, test } from "bun:test";
import { checkingNote, takesAnswerFrom } from "./decisionChecking";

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

describe("checkingNote", () => {
  const midnight = Date.UTC(2027, 0, 2);
  test("readers held back by a daily limit are said to be, until when on the reader's clock, and who may answer stays said", () => {
    expect(checkingNote({ read_waits_until: midnight }, false, "America/New_York")).toBe("Two readers check it first. A daily limit is reached, so they go on after Fri, Jan 1, 7:00 PM EST. It opens for an answer once both pass; otherwise it goes back to its agent to fix.");
    expect(checkingNote({ read_waits_until: midnight }, true, "America/New_York")).toBe("Its readers have not both passed it yet. A daily limit is reached, so they go on after Fri, Jan 1, 7:00 PM EST. It asks you, so your answer counts now.");
  });

  test("with no limit, or one that is over, it says nothing of it", () => {
    for (const d of [{}, { read_waits_until: 0 }]) for (const mine of [true, false]) expect(checkingNote(d, mine)).not.toContain("limit");
  });
});
