import { expect, test } from "bun:test";
import { conversationCommentRows } from "./commentRows";
import type { Comment } from "./commentThread";

const comment = (_id: string, conversation_id: string, content = _id): Comment => ({
  _id, conversation_id, content, created_at: 1, user_id: "reader",
});

test("readers share one index of a snapshot without mixing conversations", () => {
  let reads = 0;
  const rows = { get a() { reads++; return comment("a", "one"); }, b: comment("b", "two") };
  expect(conversationCommentRows(rows, "one").map(r => r._id)).toEqual(["a"]);
  expect(conversationCommentRows(rows, "two").map(r => r._id)).toEqual(["b"]);
  expect(conversationCommentRows(rows, "one")).toBe(conversationCommentRows(rows, "one"));
  expect(reads).toBe(1);
  expect(conversationCommentRows(rows, undefined)).toEqual([]);
});

test("new snapshots reflect edits, additions, removals and moved comments", () => {
  const original = { a: comment("a", "one"), b: comment("b", "two") };
  const before = conversationCommentRows(original, "one");
  const edited = { a: comment("a", "two", "edited"), c: comment("c", "one") };
  expect(conversationCommentRows(edited, "one").map(r => r._id)).toEqual(["c"]);
  expect(conversationCommentRows(edited, "two").map(r => r.content)).toEqual(["edited"]);
  expect(before.map(r => r._id)).toEqual(["a"]);
  expect(conversationCommentRows({}, "one")).toEqual([]);
});
