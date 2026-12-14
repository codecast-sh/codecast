// ct-110628: quoting a block that is already quoted must reopen the existing
// quote, not add a second identical chip (which then goes out twice on send).
import { test, expect, beforeEach } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { createReviewComment } from "../reviewActions";

const CONV = "conv-quote-twice";

beforeEach(() => {
  useInboxStore.setState({ reviewComments: {}, reviewMessageId: null, reviewEditingId: null } as any);
});

test("quoting the same block twice keeps one quote and reopens it", () => {
  const first = createReviewComment(CONV, "m1", 3, "const id = genCommentId();");
  useInboxStore.getState().setReviewEditingId(null); // Esc: leave it a bare quote
  const second = createReviewComment(CONV, "m1", 3, "const id = genCommentId();");

  const list = useInboxStore.getState().reviewComments[CONV] ?? [];
  expect(list.map((c) => c.quote)).toEqual(["const id = genCommentId();"]);
  expect(second).toBe(first);
  expect(useInboxStore.getState().reviewEditingId).toBe(first);
});
