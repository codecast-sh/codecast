import { describe, expect, test } from "bun:test";
import { parseScheduledTask } from "@codecast/shared/contracts";
import { performNeedsInputCheck } from "./notifications";
import { settledIdleWorld, type Rec } from "./notifications.needsInput.testkit";

// A wait names the waiting session by the ref that picks it out: when another
// session shares its short id, `cast send <short id>` alone could reach the twin.
describe("a wait told to a parent owner when the short id is shared", () => {
  const now = Date.now();
  const told = (tables: Record<string, Rec[]>) => (tables.pending_messages ?? []).filter((m) => m.conversation_id === "parent").map((m) => parseScheduledTask(m.content));

  test("names the waiting session by the longer ref", async () => {
    const { ctx, tables } = settledIdleWorld({
      conv: { short_id: "conv", team_id: "team1", is_private: false, thread_state_status: "blocked", thread_state: "Which price band for Texas?", thread_state_at: now - 30_000, parent_conversation_id: "parent" },
      extra: { teams: [{ _id: "team1", features: { org: true, session_owners: true } }], pending_messages: [], session_owners: [] },
    });
    tables.conversations.push({ _id: "parent", user_id: "u1", title: "Lead session", status: "active", team_id: "team1", message_count: 30, updated_at: now - 60_000 });
    tables.conversations.push({ _id: "conv9", user_id: "u1", short_id: "conv", title: "Another session", status: "active", team_id: "team1", message_count: 4 });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    const [frame] = told(tables);
    expect([frame?.title, frame?.waiting?.short_id]).toEqual(["Session conv1 waits on you", "conv1"]);
    expect(frame?.body).toContain("cast read conv1 and answer with cast send conv1");
  });
});
