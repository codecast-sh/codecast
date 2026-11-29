// ct-103538: which pending decisions hold an unsent typed answer, the fact the
// Decisions list row and the inbox card mark. Answering (status leaves
// pending, answerDecisionDraft drops the draft) or deleting the text clears it.
import { expect, test } from "bun:test";
import { decisionDraftKey, hasTypedDecisionDraft, typedDecisionDraftConvIds } from "../decisionQueue";

const decision = (id: string, conv: string, status = "pending"): any => ({ _id: id, conversation_id: conv, session_id: "s", question: "?", options: [], status, created_at: 1 });

test("typed Other text or a change card's note is a draft; blank text and bare ticks are not", () => {
  expect(hasTypedDecisionDraft({ otherText: "ship it" })).toBe(true);
  expect(hasTypedDecisionDraft({ note: "after the freeze" })).toBe(true);
  expect(hasTypedDecisionDraft({ otherText: "  \n" })).toBe(false);
  expect(hasTypedDecisionDraft({ picked: [1], otherOpen: true })).toBe(false);
  expect(hasTypedDecisionDraft(undefined)).toBe(false);
});

test("names the conversation of a pending decision holding typed text, and clears when answered or erased", () => {
  const decisions = { d1: decision("d1", "c1"), d2: decision("d2", "c2") };
  const drafts: Record<string, any> = { [decisionDraftKey("d1")]: { otherText: "hold it" }, c2: { draft_message: "a composer draft is not a decision's" } };
  expect([...typedDecisionDraftConvIds(decisions, drafts)]).toEqual(["c1"]);
  // Answered: the row leaves pending (the draft may linger a beat).
  expect(typedDecisionDraftConvIds({ ...decisions, d1: decision("d1", "c1", "answered") }, drafts).size).toBe(0);
  // The text erased, or the draft dropped as answering does.
  expect(typedDecisionDraftConvIds(decisions, { [decisionDraftKey("d1")]: { otherText: "" } }).size).toBe(0);
  expect(typedDecisionDraftConvIds(decisions, {}).size).toBe(0);
  // A draft for a decision this window does not hold marks nothing.
  expect(typedDecisionDraftConvIds(decisions, { [decisionDraftKey("gone")]: { otherText: "x" } }).size).toBe(0);
});

test("memoized on the two collections, so every card asks without a scan each", () => {
  const decisions = { d1: decision("d1", "c1") };
  const drafts = { [decisionDraftKey("d1")]: { otherText: "hold it" } };
  expect(typedDecisionDraftConvIds(decisions, drafts)).toBe(typedDecisionDraftConvIds(decisions, drafts));
  expect(typedDecisionDraftConvIds(decisions, { ...drafts })).not.toBe(typedDecisionDraftConvIds(decisions, drafts));
});
