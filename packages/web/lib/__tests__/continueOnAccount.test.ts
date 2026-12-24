import { afterEach, beforeEach, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { continueOnAccount } from "../limitContinue";

// The one-session continue (web's park card, the phone's banner) paints the
// "continue" before the server answers, and takes it back when none was sent.

const ID = "one".padEnd(32, "0");
const before = useInboxStore.getState();
beforeEach(() => useInboxStore.setState({ pendingMessages: {}, blockedReviveRequestedAt: {} }));
afterEach(() => useInboxStore.setState(before, true));

const painted = () => {
  const s = useInboxStore.getState();
  return { messages: (s.pendingMessages[ID] ?? []).length, stamped: ID in s.blockedReviveRequestedAt };
};
async function press(answer: () => Promise<unknown>) {
  useInboxStore.setState({ requestAccountSwitch: answer as any });
  continueOnAccount(ID, { name: "ashley", email: "ashley@example.com" });
  expect(painted()).toEqual({ messages: 1, stamped: true });
  await new Promise((r) => setTimeout(r, 0));
}

test("a session that already recovered keeps no painted continue", async () => {
  await press(async () => ({ devices: 0, conversations: 0, unreachable: 0, command_ids: [] }));
  expect(painted()).toEqual({ messages: 0, stamped: false });
});

test("a refused switch takes the continue back", async () => {
  await press(async () => { throw new Error("No online device has the account"); });
  expect(painted()).toEqual({ messages: 0, stamped: false });
});

test("a queued switch keeps it, and so does a replayed request", async () => {
  await press(async () => ({ devices: 1, conversations: 1, unreachable: 0, command_ids: ["c"] }));
  expect(painted()).toEqual({ messages: 1, stamped: true });
  useInboxStore.setState({ pendingMessages: {}, blockedReviveRequestedAt: {} });
  await press(async () => ({ devices: 1, conversations: 0, unreachable: 0, command_ids: ["c"], replayed: true }));
  expect(painted()).toEqual({ messages: 1, stamped: true });
});
