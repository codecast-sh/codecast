import { expect, test } from "bun:test";
import { formatLateAnswerNotice, isLateAnswerResend, lateAnswerResendId, parseLateAnswerNotice } from "./lateAnswer";

test("the kept words come back whole, whatever they hold", () => {
  const said = 'Your answer "Request changes" came too late and was not sent.';
  for (const notes of ["", "Use <Button> here", "one\n\nYour text, kept so you can send it again:\n\ntwo"]) {
    expect(parseLateAnswerNotice(formatLateAnswerNotice({ said, notes }))).toEqual({ said, notes });
  }
  expect(formatLateAnswerNotice({ said, notes: "x" })).toStartWith(said);
  expect(parseLateAnswerNotice("")).toBeNull();
});

test("a Send again is named after its row, and only that name marks it", () => {
  expect(lateAnswerResendId(1700000000000)).toBe("late-answer_1700000000000");
  expect(isLateAnswerResend(lateAnswerResendId(1))).toBe(true);
  for (const other of ["optimistic_1700000000000_k3x9", "late-answer", "my-late-answer_1", "", null, undefined]) expect(isLateAnswerResend(other)).toBe(false);
});

test("the call a refused answer was for rides in the notice and never leaks into the words or the sentence", () => {
  const said = 'Your answer "Blue" came too late and was not sent.';
  for (const notes of ["", "Use <Button> here", "Request: not a call"]) {
    expect(parseLateAnswerNotice(formatLateAnswerNotice({ said, notes, call: "toolu_01" }))).toEqual({ said, notes, call: "toolu_01" });
    expect(parseLateAnswerNotice(formatLateAnswerNotice({ said, notes }))).toEqual({ said, notes });
  }
  // A notice written before the call was named has none.
  expect(parseLateAnswerNotice(`${said}\n\nYour text, kept so you can send it again:\n\nwords`)).toEqual({ said, notes: "words" });
});

test("a plan menu's refusal reads the same way: its sentence, the words, the call", () => {
  const said = 'Your answer "Start (clear context)" was not sent: Claude\'s menu has no line that clears the context. No key was pressed.';
  for (const notes of ["", "tighten the error path"]) {
    expect(parseLateAnswerNotice(formatLateAnswerNotice({ said, notes, call: "toolu_01" }))).toEqual({ said, notes, call: "toolu_01" });
  }
  // A client from before the notice existed draws the content as it is: the sentence is its first paragraph.
  expect(formatLateAnswerNotice({ said, notes: "x" })).toStartWith(said);
});
