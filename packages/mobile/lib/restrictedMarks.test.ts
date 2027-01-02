import { expect, test } from "bun:test";
import { commentNotSentMark, markLabel, restrictedMark } from "./restrictedMarks";

test("a restricted task carries a mark that says its edits stay here, an open or unlinked one carries none", () => {
  expect(restrictedMark({ provider: "jira", restricted: true })).toEqual({ words: "Edits stay in Codecast", why: "Restricted in Jira" });
  expect(restrictedMark({ provider: "jira" })).toBeNull();
  expect(restrictedMark(undefined)).toBeNull();
});

test("a comment kept here carries Not sent to Jira with the reason the server stored, others carry none", () => {
  expect(commentNotSentMark({ provider: "jira", not_sent: true, not_sent_why: "restricted" })).toEqual({ words: "Not sent to Jira", why: "The issue was restricted in Jira" });
  expect(commentNotSentMark({ provider: "jira", not_sent: true, not_sent_why: "elsewhere" })?.why).toBe("This task is filed outside the workspace of its Jira project");
  expect(commentNotSentMark({ provider: "jira", not_sent: true, not_sent_why: "unsynced" })?.why).toBe("This project no longer syncs with Jira");
  expect(commentNotSentMark({ provider: "jira", not_sent: true, not_sent_why: "failed" })?.why).toBe("Jira did not accept it");
  // A comment kept before the server stored a reason says only that it was not sent.
  expect(commentNotSentMark({ provider: "jira", not_sent: true })).toEqual({ words: "Not sent to Jira" });
  expect(commentNotSentMark({ provider: "jira" })).toBeNull();
  expect(commentNotSentMark(undefined)).toBeNull();
});

test("a screen reader gets the words and the reason", () => {
  expect(markLabel({ words: "Not sent to Jira", why: "Jira did not accept it" })).toBe("Not sent to Jira. Jira did not accept it");
  expect(markLabel({ words: "Not sent to Jira" })).toBe("Not sent to Jira");
});
