import { expect, test } from "bun:test";
import { DECISION_PUSH_CATEGORIES, decisionPushAnswer, decisionPushCategory, decisionPushMark, decisionPushPick, parseDecisionPushAnswer, pushAnswersCard } from "./decisionPush";

const card = { id: "sd-1", question: "Ship it?", options: [{ label: "Ship" }, { label: "No" }, { label: "Revise" }] };

test("every button a category registers names one of its card's options", () => {
  const answer = decisionPushAnswer(card);
  const category = DECISION_PUSH_CATEGORIES.find((c) => c.id === decisionPushCategory(answer.options))!;
  expect(category.actions.map((a) => a.label)).toEqual(["1", "2", "3"]);
  expect(category.actions.map((a) => decisionPushPick(a.id, answer))).toEqual([0, 1, 2]);
});

test("a plain tap, a dismissal and a number the card lacks pick nothing", () => {
  const answer = decisionPushAnswer(card);
  for (const id of ["expo.modules.notifications.actions.DEFAULT", "join", "option_0", "option_4"]) expect(decisionPushPick(id, answer)).toBeNull();
});

test("the mark moves when the question, an option or their order does", () => {
  const mark = decisionPushMark(card);
  expect(decisionPushMark({ ...card, question: "Ship it now?" })).not.toBe(mark);
  expect(decisionPushMark({ ...card, options: [card.options[1], card.options[0], card.options[2]] })).not.toBe(mark);
  expect(decisionPushMark({ question: card.question, options: card.options.map((o) => ({ ...o, description: "said better" })) })).toBe(mark);
});

test("a card asked again, given a command or moved to a protected category no longer takes the push's number", () => {
  const asked = { ...card, category: "approach", created_at: 1 };
  const answer = decisionPushAnswer(asked);
  expect(pushAnswersCard(answer, { ...asked, kind: "single" })).toBe(true);
  for (const change of [{ run: { argv: [] } }, { category: "external" }, { category: "scope" }, { kind: "multi" }, { plan_review: {} }, { created_at: 2 }]) expect(pushAnswersCard(answer, { ...asked, ...change })).toBe(false);
});

test("push data is untrusted: anything but a whole answer is none", () => {
  const answer = decisionPushAnswer(card);
  expect(parseDecisionPushAnswer({ type: "decision_waiting", answer })).toEqual(answer);
  for (const data of [null, undefined, {}, { answer: null }, { answer: { ...answer, options: 9 } }, { answer: { ...answer, mark: 3 } }, { answer: { ...answer, decision_id: "" } }]) expect(parseDecisionPushAnswer(data)).toBeNull();
});
