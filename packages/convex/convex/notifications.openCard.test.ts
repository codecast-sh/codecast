import { expect, test } from "bun:test";
import { performNeedsInputCheck, performRaiseHeldAsk } from "./notifications";
import type { Rec } from "./notifications.needsInput.testkit";
import { roleWorld } from "./notifications.owners.testkit";

test("beside an open card only a separate ask goes to its people, and not to one the card already asks", async () => {
  const look = async (asked: string, thread_state: string, patch: Rec = {}) => {
    const { ctx, tables } = roleWorld(true);
    (tables.session_decisions ??= []).push({ _id: "d1", conversation_id: "conv1", user_id: "u1", status: "pending", blocking: true, asked_user_ids: [asked], question: "Change the support page?" });
    const conv = tables.conversations[0];
    Object.assign(conv, { thread_state, thread_state_status: "blocked", ...patch });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    // The card is the one ask the role hears of, so nothing says it was told of the pin.
    expect(conv.hand_wake_notified_key).toBeUndefined();
    const res = await performRaiseHeldAsk(ctx as any, { conversation_id: "conv1" as any, once: true });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    return [res, tables.notifications.map((n: Rec) => n.recipient_user_id)];
  };
  expect(await look("u2", "Four answers to come\nYou: may the invoice reply go out")).toEqual(["raised", ["u1"]]);
  expect(await look("u2", "Waiting for Sam to answer the card")).toEqual(["later", []]);
  expect(await look("u1", "Waiting on the card\nYou: answer the card")).toEqual(["later", []]);
  // Nor does a verdict that a person is needed: it may only be reading the card.
  expect(await look("u2", "Waiting for Sam", { settle_verdict: "needs_input", settle_ask: { need: "decision", text: "Answer the card" } })).toEqual(["later", []]);
});

test("a worker's block that asks nothing of the person stays with its lead, until the lead is gone, cannot hear or no longer has it", async () => {
  const look = async (thread_state: string, lead: Rec = {}, worker: Rec = {}) => {
    const { ctx, tables } = roleWorld(true);
    tables.conversations.push({ _id: "lead", user_id: "u1", status: "active", message_count: 9, updated_at: Date.now(), ...lead });
    Object.assign(tables.conversations[0], { thread_state, thread_state_status: "blocked", is_subagent: true, parent_conversation_id: "lead", spawned_by_conversation_id: "lead", ...worker });
    tables.devices = [{ _id: "dv1", user_id: "u1", device_id: "off", last_seen: Date.now() - 5 * 86_400_000 }, { _id: "dv2", user_id: "u1", device_id: "on", last_seen: Date.now() }];
    const { hand_wake_notified_key } = tables.conversations[0];
    return await performRaiseHeldAsk(ctx as any, { conversation_id: "conv1" as any, episode: hand_wake_notified_key, once: true });
  };
  const own = "No tests run: this machine refuses a closed network\nNext: the lead picks another machine";
  expect(await look(own)).toBe("later");
  expect(await look(own, { inbox_killed_at: Date.now() })).toBe("raised");
  expect(await look(own, { owner_device_id: "on" })).toBe("later");
  expect(await look(own, { owner_device_id: "off" })).toBe("raised");
  expect(await look(own, {}, { parent_released_at: Date.now() })).toBe("raised");
  expect(await look("The rebase is stuck\nYou: name an account with room")).toBe("raised");
});
