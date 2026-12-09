// ct-107599: bringing a sent message back into the composer keeps the draft
// there, withdraws a send not yet delivered, and leaves a delivered one alone.
import { beforeEach, expect, test } from "bun:test";
import { useInboxStore } from "../store/inboxStore";
import { seedComposer } from "./composerPrefill";
import { lastSentMessage, recallSentMessage } from "./recallSentMessage";

const CONV = "recall-conv";
const SENT = "okay lets move more workflows into this ignore 8x runners\n\n- keep `ci.yml`";
let cancelled: Array<{ convId: string; ref: unknown }> = [];

beforeEach(() => {
  cancelled = [];
  useInboxStore.setState({
    composerPrefill: null,
    cancelPendingMessage: async (convId: string, ref: unknown) => { cancelled.push({ convId, ref }); return "cancelled"; },
  } as any);
});

const seed = () => useInboxStore.getState().composerPrefill!;

test("a delivered message is handed to its composer whole and stays in the transcript", () => {
  recallSentMessage(CONV, SENT, null);
  expect(seed()).toEqual({ convId: CONV, fill: "", add: SENT });
  expect(seedComposer("", false, seed())).toBe(SENT);
  expect(cancelled).toEqual([]);
});

test("a draft already in the composer is kept, with the recalled text under it", () => {
  recallSentMessage(CONV, SENT, null);
  const next = seedComposer("half a thought", false, seed());
  expect(next).toBe(`half a thought\n\n${SENT}`);
  // An attached image keeps its draft too: the text joins it instead of replacing it.
  expect(seedComposer("", true, seed())).toBe(SENT);
});

test("a message still on its way is withdrawn, so only the corrected resend reaches the agent", async () => {
  recallSentMessage(CONV, SENT, { clientId: "c-1" });
  expect(seed().add).toBe(SENT);
  await Promise.resolve();
  expect(cancelled).toEqual([{ convId: CONV, ref: { clientId: "c-1" } }]);
});

test("an empty message recalls nothing", () => {
  recallSentMessage(CONV, "   ", null);
  expect(useInboxStore.getState().composerPrefill).toBeNull();
});

test("the composer's ⌘↑ finds the newest message this viewer sent: a pending send first, else their last prompt", () => {
  const sent = [
    { _id: "a", role: "user" as const, content: "mine", timestamp: 1 },
    { _id: "b", role: "user" as const, content: "a teammate's", timestamp: 2, from_user_id: "u2" },
  ];
  expect(lastSentMessage(undefined, sent, "u1")).toEqual({ content: "mine", withdraw: null });
  expect(lastSentMessage(undefined, sent, "u2")).toEqual({ content: "a teammate's", withdraw: null });
  const pending = [{ role: "user", content: "on its way", _clientId: "c-9" }, { role: "user", content: "\u0003" }];
  expect(lastSentMessage(pending, sent, "u1")).toEqual({ content: "on its way", withdraw: { clientId: "c-9" } });
  expect(lastSentMessage([], [], "u1")).toBeNull();
});
