import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";

async function fixture() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const loop = { status: "armed" as const, armed_at: now - 80000, wakeup_at: now - 100, event_at: now - 80000, prompt: "Review the next batch" };
  const user = await t.run(ctx => ctx.db.insert("users", { name: "Owner" }));
  const conversation_id = await t.run(ctx => ctx.db.insert("conversations", {
    user_id: user, agent_type: "claude_code", session_id: "session", owner_device_id: "device",
    started_at: now - 100000, updated_at: now, message_count: 1, is_private: true, status: "active", loop_state: loop,
  } as any));
  const ticket = { conversation_id, session_id: "session", device_id: "device", armed_at: loop.armed_at, wakeup_at: loop.wakeup_at, prompt: loop.prompt };
  const owner = t.withIdentity({ subject: user + "|session" });
  const queued = () => t.run(ctx => ctx.db.query("pending_messages").collect());
  return { t, owner, ticket, queued, loop };
}

test("a probe sends nothing and a replay of the handoff consumes the same arm once", async () => {
  const { t, owner, ticket, queued } = await fixture();
  expect(await owner.mutation(api.pendingMessages.transferLoop, { ...ticket, probe: true })).toBe("ready");
  expect(await queued()).toHaveLength(0);
  expect(await owner.mutation(api.pendingMessages.transferLoop, { ...ticket, probe: false })).toBe("scheduled");
  await new Promise(resolve => setTimeout(resolve, 20));
  await t.finishInProgressScheduledFunctions();
  expect(await queued()).toHaveLength(1);
  await Promise.all([1, 2].map(() => t.mutation(internal.pendingMessages.fireTransferredLoop, ticket)));
  expect(await queued()).toMatchObject([{ content: "Review the next batch", origin: "scheduler" }]);
  expect(await owner.mutation(api.pendingMessages.transferLoop, { ...ticket, probe: true })).toBe("stale");
});

test("a different owner, native fire, cancellation, new arm or kill invalidates the ticket", async () => {
  const { t, owner, ticket, queued, loop } = await fixture();
  expect(await owner.mutation(api.pendingMessages.transferLoop, { ...ticket, device_id: "other", probe: true })).toBe("stale");
  for (const patch of [
    { loop_state: { ...loop, prompt: "different" } }, { loop_state: { ...loop, status: "waking" as const } }, { loop_state: { ...loop, status: "stopped" as const } },
    { loop_state: { ...loop, armed_at: Date.now() } }, { loop_state: loop, inbox_killed_at: Date.now() },
  ]) {
    await t.run(ctx => ctx.db.patch(ticket.conversation_id, patch));
    await t.mutation(internal.pendingMessages.fireTransferredLoop, ticket);
  }
  expect(await queued()).toHaveLength(0);
});

test("only an outstanding server limit confirms the host and device", async () => {
  const { t, owner, ticket } = await fixture();
  const lifecycle = () => owner.query(api.conversations.getConversationLifecycle, { conversation_id: ticket.conversation_id });
  expect((await lifecycle())?.limited_session).toBeNull();
  await t.run(ctx => ctx.db.patch(ticket.conversation_id, { pending_api_error: true, pending_api_error_kind: "limit" }));
  expect((await lifecycle())?.limited_session).toEqual({ session: "session", device: "device" });
  await t.run(ctx => ctx.db.patch(ticket.conversation_id, { pending_api_error: false }));
  expect((await lifecycle())?.limited_session).toBeNull();
});
