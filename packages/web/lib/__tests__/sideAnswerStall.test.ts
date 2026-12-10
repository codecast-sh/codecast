import { describe, expect, test } from "bun:test";
import { sideAnswerView } from "../sideAnswers";
import { sideAnswerStub } from "../../store/sideAnswerTypes";

// ct-108526: the server's read is bounded at about four minutes (convex
// sessionAsk.ts: a 120s scan, then 20s and 90s model calls). A question still
// pending past that is not going to be answered, yet the panel kept showing
// "Reading the session" with no Ask again. In the report the person waited six
// minutes (rp-38068, 1:17:39 to 1:23:42) and left without an answer.
describe("a side answer pending past the server's read bound", () => {
  const asked = 1_800_000_000_000;
  const row = sideAnswerStub({ conversationId: "c1", question: "What did this change?", clientId: "btw:1", now: asked });

  test("after six minutes the panel offers Ask again instead of 'Reading the session'", () => {
    expect(sideAnswerView(row, asked + 6 * 60_000).kind).not.toBe("pending");
  });
});
