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
