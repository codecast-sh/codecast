import { describe, expect, test } from "bun:test";
import { parseScheduledTask } from "@codecast/shared/contracts";
import { performNeedsInputCheck } from "./notifications";
import { performSetIdleSummary } from "./idleSummary";
import { settledIdleWorld, type Rec } from "./notifications.needsInput.testkit";

// A blocked pin is the session's word on the turn that wrote it. Once its
// owner answers and the session takes another turn without pinning again,
// the pin no longer says it waits (rowPinPredatesTurn), so the owner is not
// told again; a turn that does end asking reaches it through its settle.
describe("a blocked pin from before the latest turn", () => {
  const now = Date.now();
  const told = (tables: Record<string, Rec[]>) => (tables.pending_messages ?? []).filter((m) => m.conversation_id === "parent").map((m) => parseScheduledTask(m.content)?.waiting?.why);

  test("tells the parent nothing until the turn's settle asks", async () => {
    const { ctx, tables } = settledIdleWorld({
      conv: { short_id: "jx7wait", team_id: "team1", is_private: false, thread_state_status: "blocked", thread_state: "Which price band for Texas?", thread_state_at: now - 30_000, parent_conversation_id: "parent" },
      extra: { teams: [{ _id: "team1", features: { org: true, session_owners: true } }], pending_messages: [], session_owners: [] },
    });
    tables.conversations.push({ _id: "parent", user_id: "u1", title: "Lead session", status: "active", team_id: "team1", message_count: 30, updated_at: now - 60_000 });

    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(told(tables)).toEqual(["blocked"]);
    // The parent answered; the session took that turn and ended it without pinning again.
    Object.assign(tables.conversations[0], { message_count: tables.conversations[0].message_count + 2, last_turn_at: now - 10_000, updated_at: now - 5_000 });
    expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).reason).toBe("agent_owner");
    expect(told(tables)).toEqual(["blocked"]);
    await performSetIdleSummary(ctx as any, { conversation_id: "conv1", settle_verdict: "needs_input" });
    expect(told(tables)).toEqual(["blocked", "waiting"]);
  });
});
