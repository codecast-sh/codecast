import { expect, test } from "bun:test";
import { useInboxStore } from "../../../store/inboxStore";
import { answerDecisions, dismissDecisions, sharedAnswers } from "../decisionBulk";

// A selection's palette answers ("Answer: Approve") reach every open decision that offers the label. A plan review's card offers
// Approve too, but is answered on the plan's page, so a pick never reaches it; a dismissal still does.
const card = (id: string, over: Record<string, unknown> = {}): any => ({
  _id: id, short_id: id, conversation_id: "c1", question: "Review plan: Rollout, round 1", kind: "single", status: "pending", blocking: true, created_at: 1,
  options: [{ label: "Approve" }, { label: "Request changes" }], ...over,
});
const plan = card("d-plan", { plan_review: { plan_id: "p1", round: 1, hash: "h" } });
const plain = card("d-plain");

test("a shared answer and a bulk answer leave a plan's card out, and a dismissal takes it", () => {
  const calls: string[] = [];
  const real = useInboxStore.getState();
  useInboxStore.setState({ answerDecision: ((id: string, a: any) => { calls.push(`${a.dismiss ? "dismiss" : "answer"}:${id}`); return Promise.resolve(); }) as any });
  try {
    expect(sharedAnswers([plan, plain])).toEqual(["Approve", "Request changes"]);
    expect(sharedAnswers([plan])).toEqual([]);
    expect(answerDecisions([plan, plain], "Approve")).toBe(1);
    expect(dismissDecisions([plan, plain])).toBe(2);
    expect(calls).toEqual(["answer:d-plain", "dismiss:d-plan", "dismiss:d-plain"]);
  } finally {
    useInboxStore.setState({ answerDecision: real.answerDecision });
  }
});
