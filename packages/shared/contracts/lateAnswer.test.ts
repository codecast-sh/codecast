import { expect, test } from "bun:test";
import { formatLateAnswerNotice, parseLateAnswerNotice } from "./lateAnswer";

test("the kept words come back whole, whatever they hold", () => {
  const said = 'Your answer "Request changes" came too late and was not sent.';
  for (const notes of ["", "Use <Button> here", "one\n\nYour text, kept so you can send it again:\n\ntwo"]) {
    expect(parseLateAnswerNotice(formatLateAnswerNotice({ said, notes }))).toEqual({ said, notes });
  }
  expect(formatLateAnswerNotice({ said, notes: "x" })).toStartWith(said);
  expect(parseLateAnswerNotice("")).toBeNull();
});
