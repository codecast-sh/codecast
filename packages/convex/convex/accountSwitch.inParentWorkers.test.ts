import { describe, expect, test } from "bun:test";
import { actedBlockedConversations, skippedBlockedWorkers } from "./ccAccountsShared";

// 2026-12-16: a revive with --include-subagents continued a calendar
// workflow's parent and each of its in-process workers. Every continue to a
// worker handed it a process of its own, so twenty workers became twenty
// separate sessions beside the parent that resumed the same work.
const limit = { pending_api_error: true, pending_api_error_kind: "limit", agent_type: "claude_code" };
const parent = { ...limit, _id: "conversations_parent", runs_in_parent: false };
const worker = (n: number, parentId = "conversations_parent") => ({ ...limit, _id: `conversations_w${n}`, runs_in_parent: true, parent_conversation_id: parentId });

describe("reviving workers that run inside their parent", () => {
  test("a revive that reaches the parent leaves its in-process workers to it", () => {
    const rows = [parent, worker(1), worker(2)];
    expect(actedBlockedConversations(rows, true)).toEqual([parent]);
    expect(skippedBlockedWorkers(rows, true).map((c) => c._id)).toEqual(["conversations_w1", "conversations_w2"]);
  });

  test("a worker whose parent is not being revived is still continued when asked", () => {
    const orphan = worker(3, "conversations_elsewhere");
    expect(actedBlockedConversations([parent, orphan], true)).toEqual([parent, orphan]);
    expect(skippedBlockedWorkers([parent, orphan], true)).toEqual([]);
  });

  test("without --include-subagents workers are skipped as before", () => {
    const rows = [parent, worker(1)];
    expect(actedBlockedConversations(rows, false)).toEqual([parent]);
    expect(skippedBlockedWorkers(rows, false).map((c) => c._id)).toEqual(["conversations_w1"]);
  });
});
