import { afterAll, beforeAll, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { makeDispatchBinding } from "../../lib/dispatchBinding";

// ct-106603: a person presses an answer on a question its session already
// withdrew, in a window that had not heard of the withdrawal. The press sends
// the resolution patch the server keeps as the row's late answer
// (sessionDecisions.withdrawnReplacement.test.ts drives that patch through the
// dispatch rail), and once the server's copy arrives the row reads withdrawn
// with that late answer, never as answered.
const s = () => useInboxStore.getState() as any;
const sent: Array<{ action: string; patches: any }> = [];
const owner = {};
beforeAll(() => s()._setDispatch(makeDispatchBinding(async ({ action, patches }: any) => { sent.push({ action, patches }); return null; }), { owner }));
afterAll(() => s()._clearDispatch(owner));
const flush = () => new Promise((r) => setTimeout(r, 20));

it("a press that lost the race to a withdrawal ends as the withdrawn row with its late answer", async () => {
  const A = "a".repeat(32);
  const row = { _id: A, conversation_id: "c1", session_id: "s1", status: "pending", question: "Ship the draft as it is?", options: [{ label: "Approve" }, { label: "Revise" }], created_at: 1, blocking: true };
  useInboxStore.setState({ currentUser: { _id: "u1" }, sessionDecisions: { [A]: row }, pending: {} } as any);

  s().answerDecision(A, { index: 0 });
  await flush();
  const answer = sent.find((x) => x.action === "answerDecision");
  expect(answer?.patches?.session_decisions?.[A]).toMatchObject({ status: "answered", answer_index: 0 });
  // A question bound to no run: the press sent "Decision: Approve" into the session itself, as the server records.
  expect(sent.some((x) => x.action === "sendMessage")).toBe(true);

  // The server kept it as the late answer and refused it as the answer; its copy, pushed after the ack, wins.
  const late_answer = { label: "Approve", user_id: "u1", at: 5, sent_to_session: true };
  s().syncTable("sessionDecisions", [{ ...row, status: "withdrawn", resolved_at: 4, late_answer }], { isDelta: true });
  await flush();
  const now = s().sessionDecisions[A];
  expect(now.status).toBe("withdrawn");
  expect(now.answer_index).toBeUndefined();
  expect(now.resolved_at).toBe(4);
  expect(now.late_answer).toEqual(late_answer);
});
