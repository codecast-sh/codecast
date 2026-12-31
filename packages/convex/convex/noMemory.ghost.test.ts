// A session without memory that was deleted and is restarted from a tab that still remembers it comes back without memory: the
// tab sends what it remembers (its row's no_memory), and the row made again takes it (docs/architecture/no-memory.md NM1).
import { describe, expect, test } from "bun:test";
import { resolveRestartTarget } from "./conversations";
import { RESTART_GHOST_ARGS } from "./lib/sessionStarts";
import { makeFakeDb } from "./testDb";

const USER = "users_me" as any;
const ctx = () => ({ db: makeFakeDb({ conversations: [], directory_team_mappings: [] }) }) as any;
const ghost = { session_id: "s1", project_path: "/Users/me/src/proj", agent_type: "claude_code", title: "Quiet work" };

describe("a deleted session restarted from a stale tab", () => {
  test("the row made again runs without memory when the tab says it did", async () => {
    const { conv, restored } = await resolveRestartTarget(ctx(), USER, "conversations_gone" as any, { ...ghost, no_memory: true });
    expect(restored).toBe(true);
    expect(conv.no_memory).toBe(true);
  });
  test("a tab that says nothing, or says false, makes an ordinary row, with no such key", async () => {
    for (const extra of [{}, { no_memory: false }]) {
      const { conv } = await resolveRestartTarget(ctx(), USER, "conversations_gone" as any, { ...ghost, ...extra });
      expect("no_memory" in conv).toBe(false);
    }
  });
  test("both restart mutations take the field", () => {
    expect(Object.keys(RESTART_GHOST_ARGS)).toContain("no_memory");
  });
});
