import { test, expect } from "bun:test";
import { pullRequestRepository } from "./entityLinks";
import { knownPullRequestIds } from "./gitToolOutcome";

// ct-105286: a session that started in codecast-sh/codecast and then worked in
// a second repository (Littlebird) opened PR #23084 there. A bare "#23084" must
// link to the repository the conversation knows that PR in, not the session's own.
const SESSION_REPO = "codecast-sh/codecast";
const OTHER = "littlebird-ai/littlebird";

test("a bare PR number known only in a second repository resolves to that repository", () => {
  const known = new Set([`${OTHER}#23084`]);
  expect(pullRequestRepository(23084, known, SESSION_REPO)).toBe(OTHER);
});

test("a PR named by number after its link in a second repository is not known in the session's own", () => {
  const messages = [
    { content: "Opened https://github.com/Littlebird-AI/littlebird/pull/23084" },
    { content: "PR #23084 changes the chat-mode picker to neon colors." },
  ];
  const ids = knownPullRequestIds(SESSION_REPO, messages, [], new Set());
  expect(ids.has(`${OTHER}#23084`)).toBe(true);
  expect(ids.has(`${SESSION_REPO}#23084`)).toBe(false);
});
