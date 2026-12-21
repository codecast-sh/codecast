// answerOpenToChange is the one rule for "may a person still change this answer", shared by the dispatch guard, the
// server's settle hook and the web store. An approval card is answered once (its answer merges, revises or drops the
// change), so it is never open to change; an ordinary answered decision is (ct-112359).
import { expect, test } from "bun:test";
import { answerOpenToChange } from "./inboxMembership";

const answered = { status: "answered", answered_by: { kind: "user" } };

test("an ordinary answered decision is open to a changed answer", () => {
  expect(answerOpenToChange(answered)).toBe(true);
  expect(answerOpenToChange({ ...answered, approval_card: false })).toBe(true);
});

test("an answered approval card is not", () => {
  expect(answerOpenToChange({ ...answered, approval_card: true })).toBe(false);
});

test("a row that is not answered is not open to change", () => {
  expect(answerOpenToChange({ status: "pending" })).toBe(false);
  expect(answerOpenToChange({ status: "dismissed" })).toBe(false);
});
