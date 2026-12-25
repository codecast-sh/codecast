// What an app shows when the server refuses its answer to a run's form (convex lib/decisionFormAnswer): the answer is
// painted at once, and the refusal opens the card again with nothing sent to the session, so it waits for an answer
// rather than reading as given.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { makeAppDispatch } from "../../lib/hostedKick";

const s = () => useInboxStore.getState() as any;
const D = "e".repeat(32);
const owner = {};
const messages: unknown[] = [];
beforeAll(() => s()._setDispatch(makeAppDispatch(async ({ action }) => {
  if (action === "answerDecision") throw new Error("Uncaught Error: This version of the app can't tell whether you chose Region.");
  return null;
}, async () => {}), { owner }));
afterAll(() => s()._clearDispatch(owner));

test("a refused answer to a run's form opens the card again", async () => {
  useInboxStore.setState({
    currentUser: { _id: "u1" }, pending: {}, addOptimisticMessage: () => "c1", sendMessage: (...a: unknown[]) => { messages.push(a); },
    sessionDecisions: { [D]: {
      _id: D, short_id: "sd-9", conversation_id: "c1", session_id: "s1", question: "Where?", kind: "form", options: [], blocking: true,
      form: { fields: [{ key: "region", label: "Region", type: "select", options: ["North", "South"] }] }, workflow_run_id: "run1", created_at: 1, status: "pending",
    } },
  } as any);
  // As an older app sends it: no word on whether the field was chosen.
  Promise.resolve(s().answerDecision(D, { json: { region: "North" } })).catch(() => {});
  expect(s().sessionDecisions[D].status).toBe("answered");
  await new Promise((r) => setTimeout(r, 50));
  expect(s().sessionDecisions[D]).toMatchObject({ status: "pending" });
  expect(s().sessionDecisions[D].answer_json).toBeUndefined();
  expect(messages).toEqual([]);
});
