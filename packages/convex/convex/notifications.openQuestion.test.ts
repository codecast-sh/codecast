import { describe, expect, test } from "bun:test";
import { performNeedsInputCheck } from "./notifications";
import { settledIdleWorld } from "./notifications.needsInput.testkit";

describe("needs-input push — AskUserQuestion", () => {
  test("an open poll pushes the question text, even while status says working", async () => {
    const now = Date.now();
    const { ctx, tables, scheduled } = settledIdleWorld({
      conv: { updated_at: now - 2_000 },
      session: { agent_status: "working", agent_status_updated_at: now - 2_000 },
      messages: [
        {
          _id: "m1",
          conversation_id: "conv1",
          role: "assistant",
          content: "",
          timestamp: now - 1_000,
          tool_calls: [
            {
              id: "tu1",
              name: "AskUserQuestion",
              input: JSON.stringify({ questions: [{ question: "Deploy to prod?" }] }),
            },
          ],
        },
      ],
    });
    const res = await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(res.notified).toBe(true);
    expect(tables.conversations[0].needs_input_notified_key).toBe("5:awaiting_input");
    expect(tables.push_outbox.length).toBe(1);
    expect(tables.push_outbox[0].body).toBe("Deploy to prod?");
    // The card names the question too.
    expect(tables.conversations[0]).toMatchObject({ settle_verdict: "needs_input", settle_ask: { need: "answer", text: "Deploy to prod?" } });
  });

  test("the same question asked again is stamped again, so the card keeps it", async () => {
    const now = Date.now();
    const { ctx, tables } = settledIdleWorld({
      conv: { updated_at: now - 2_000, settle_verdict: "needs_input", settle_verdict_at: now - 60_000, settle_ask: { need: "answer", text: "Deploy to prod?" } },
      session: { agent_status: "working", agent_status_updated_at: now - 2_000 },
      messages: [{ _id: "m1", conversation_id: "conv1", role: "assistant", content: "", timestamp: now - 1_000,
        tool_calls: [{ id: "tu2", name: "AskUserQuestion", input: JSON.stringify({ questions: [{ question: "Deploy to prod?" }] }) }] }],
    });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(tables.conversations[0].settle_verdict_at).toBeGreaterThanOrEqual(now);
  });

  test("an answered poll (tool_result is newer) does not push", async () => {
    const now = Date.now();
    const { ctx, tables } = settledIdleWorld({
      conv: { updated_at: now - 2_000 },
      session: { agent_status: "working", agent_status_updated_at: now - 2_000 },
      messages: [
        {
          _id: "m1",
          conversation_id: "conv1",
          role: "assistant",
          content: "",
          timestamp: now - 10_000,
          tool_calls: [{ id: "tu1", name: "AskUserQuestion", input: "{}" }],
        },
        {
          _id: "m2",
          conversation_id: "conv1",
          role: "user",
          content: "yes",
          timestamp: now - 1_000,
        },
      ],
    });
    const res = await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(res.notified).toBe(false);
    expect(tables.notifications.length).toBe(0);
  });
});
