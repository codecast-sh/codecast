import { expect, test } from "bun:test";
import { commentNotSentMark, restrictedLine } from "./restrictedMarks";

test("a restricted task says its edits stay here, an open or unlinked one says nothing", () => {
  expect(restrictedLine({ provider: "jira", restricted: true })).toBe("Edits stay in Codecast");
  expect(restrictedLine({ provider: "jira" })).toBeNull();
  expect(restrictedLine(undefined)).toBeNull();
});

test("a comment kept here is marked Not sent to Jira, others are not", () => {
  expect(commentNotSentMark({ provider: "jira", not_sent: true })).toBe("Not sent to Jira");
  expect(commentNotSentMark({ provider: "jira" })).toBeNull();
  expect(commentNotSentMark(undefined)).toBeNull();
});
