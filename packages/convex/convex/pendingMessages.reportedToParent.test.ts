import { performTellParent } from "./workerSettle";
import { describe, expect, test } from "bun:test";
import { enqueuePendingMessage, performSessionSend } from "./pendingMessages";
import { makeFakeDb } from "./testDb";

// A spawned worker that sends its result to its parent marks that it reported,
// so the settle wake does not tell the parent again (workerSettle.ts). New
// input to the worker opens a turn that owes its own report.

const USER = "users_me";

function world() {
  const tables: Record<string, any[]> = {
    users: [{ _id: USER }],
    conversations: [
      { _id: "conversations_parent", user_id: USER, short_id: "jxparnt", session_id: "s-parent", status: "active" },
      { _id: "conversations_worker", user_id: USER, short_id: "jxworkr", session_id: "s-worker", status: "active", is_subagent: true, parent_conversation_id: "conversations_parent" },
      { _id: "conversations_other", user_id: USER, short_id: "jxother", session_id: "s-other", status: "active" },
    ],
    pending_messages: [],
  };
  return { ctx: { db: makeFakeDb(tables) }, tables, row: (id: string) => tables.conversations.find((c) => c._id === `conversations_${id}`) };
}

describe("a worker's report to its parent", () => {
  test("stamps the worker, and only a send to its own parent does", async () => {
    const { ctx, row } = world();
    await performSessionSend(ctx as any, USER as any, { to: "jxother", body: "fyi", from: "jxworkr" });
    expect(row("worker").reported_to_parent_at).toBeUndefined();
    await performSessionSend(ctx as any, USER as any, { to: "jxparnt", body: "done: all green", from: "jxworkr" });
    expect(row("worker").reported_to_parent_at).toBeGreaterThan(0);
  });

  test("new input to the worker clears the stamp", async () => {
    const { ctx, row } = world();
    await performSessionSend(ctx as any, USER as any, { to: "jxparnt", body: "done", from: "jxworkr" });
    await enqueuePendingMessage(ctx as any, row("worker"), USER as any, { content: "one more thing" });
    expect(row("worker").reported_to_parent_at).toBeUndefined();
  });
});

test("only a new parent request renews delivery after an explicit result", async () => {
  const { ctx, row, tables } = world();
  const worker = row("worker");
  const session = { conversation_id: worker._id, agent_status: "done", agent_status_updated_at: Date.now() };
  tables.managed_sessions = [session];
  worker.message_count = 10;
  const settle = () => performTellParent(ctx, { conversation_id: worker._id });
  await performSessionSend(ctx as any, USER as any, { from: "jxworkr", to: "jxparnt", body: "ready", intent: "done" });
  for (const [from, intent] of [["jxother", "request"], ["jxparnt", "inform"], ["jxparnt", "request"]] as const) {
    await performSessionSend(ctx as any, USER as any, { from, to: "jxworkr", body: "update", intent });
    // Another worker settling while this input is queued sees the previous status.
    expect((await settle()).told).toBe(0);
    worker.has_pending_messages = false;
    worker.message_count++;
    session.agent_status_updated_at = Date.now() + 1000;
    expect((await settle()).told).toBe(intent === "request" && from === "jxparnt" ? 1 : 0);
  }
  expect(tables.pending_messages.filter(m => m.conversation_id === row("parent")._id)).toHaveLength(2);
});

describe("delivery across overlapping assignments", () => {
  function fixture() {
    const { ctx, row, tables } = world();
    const worker = row("worker");
    worker.message_count = 10;
    tables.managed_sessions = [{ conversation_id: worker._id, agent_status: "done", agent_status_updated_at: Date.now() + 360000 }];
    const send = (from: string, to: string, intent: "request" | "inform" | "done") =>
      performSessionSend(ctx as any, USER as any, { from, to, intent, body: intent, client_id: intent });
    const receive = () => {
      for (const m of tables.pending_messages) if (m.conversation_id === worker._id) m.status = "delivered";
      worker.has_pending_messages = false;
    };
    return {
      receive,
      done: () => send("jxworkr", "jxparnt", "done"),
      assign: () => send("jxparnt", "jxworkr", "request"),
      note: () => send("jxother", "jxworkr", "inform"),
      settle: async (delay = 60000) => {
        receive();
        worker.message_count++;
        tables.managed_sessions[0].agent_status_updated_at = Date.now() + delay;
        return (await performTellParent(ctx, { conversation_id: worker._id })).told;
      },
    };
  }

  test("a report sent before the new request arrives covers only the earlier work", async () => {
    const f = fixture();
    await f.assign();
    await f.done();
    expect(await f.settle()).toBe(1);
  });

  test("retrying an old client id cannot close a new request", async () => {
    const f = fixture();
    await f.done();
    await f.assign();
    f.receive();
    await f.done();
    expect(await f.settle()).toBe(1);
  });

  test("a report after receipt covers the new assignment even with a queued FYI", async () => {
    const f = fixture();
    await f.assign();
    f.receive();
    await f.note();
    await f.done();
    expect(await f.settle(360000)).toBe(0);
  });

  test("unrelated pending input does not invalidate a direct completion", async () => {
    const f = fixture();
    await f.note();
    await f.done();
    expect(await f.settle(360000)).toBe(0);
  });
});
