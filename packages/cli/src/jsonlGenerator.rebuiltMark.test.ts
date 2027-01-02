import { expect, test } from "bun:test";
import { generateClaudeCodeJsonl } from "./jsonlGenerator.js";

test("names bypass for a cast that does not know the mark, and marks it as a stand-in", () => {
  const { jsonl } = generateClaudeCodeJsonl({
    conversation: {
      id: "conv", title: "t", session_id: "session", agent_type: "claude_code",
      project_path: "/tmp/project", model: null,
      message_count: 1, started_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    },
    messages: [{ role: "user", content: "hi", timestamp: "2026-01-01T00:00:00.000Z" }],
  });
  const [head, line] = jsonl.trim().split("\n").map((l) => JSON.parse(l));
  expect(head).toMatchObject({ type: "file-history-snapshot", codecastRebuilt: true });
  expect(head.permissionMode).toBeUndefined();
  expect(line).toMatchObject({ type: "user", permissionMode: "bypassPermissions", codecastRebuilt: true });
});
