import { afterAll, beforeAll, expect, it } from "bun:test";
import { parseDecisionAnswer } from "@codecast/shared/contracts";
import { useInboxStore } from "../inboxStore";

// ct-106400: a person picks an option while words they typed sit in the card's
// box. The session's message names the option as the answer and carries the
// words under it, so the agent reads both.
const s = () => useInboxStore.getState() as any;
const D = "e".repeat(32);
const owner = {};
const messages: string[] = [];
beforeAll(() => s()._setDispatch(async () => null, { owner }));
afterAll(() => s()._clearDispatch(owner));

const flush = () => new Promise((r) => setTimeout(r, 0));

it("an option sent with typed words delivers the option as the answer and the words beside it", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u1" }, pending: {},
    sessionDecisions: { [D]: { _id: D, short_id: "sd-8", conversation_id: "c1", session_id: "s1", status: "pending", question: "Who tells RS?", options: [{ label: "You write to RS" }, { label: "I draft it" }], created_at: 1, blocking: true } },
    addOptimisticMessage: () => "client-1",
    sendMessage: (_conv: string, content: string) => { messages.push(content); },
  } as any);
  s().answerDecision(D, { index: 0, text: "only if RS can do it tonight" });
  await flush();
  expect(s().sessionDecisions[D].answer_index).toBe(0);
  expect(s().sessionDecisions[D].answer_text).toBe("only if RS can do it tonight");
  expect(messages).toHaveLength(1);
  const parsed = parseDecisionAnswer(messages[0]);
  expect(parsed?.answer).toBe("You write to RS");
  expect(parsed?.detail).toBe("only if RS can do it tonight");
});
