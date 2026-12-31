import { afterAll, beforeAll, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { syncDecisionDetails } from "../../hooks/useSyncDecisionDetail";

// A decision is held as a list row (sessionDecisions, its one home) and, once opened, as a detail. On the decision
// page the list row's feed is not mounted, so the detail feed keeps the row current for the page and every other
// reader of the row.
const s = () => useInboxStore.getState() as any;
const D = "f".repeat(32);
const OTHER = "e".repeat(32);
const owner = {};
beforeAll(() => s()._setDispatch(async () => null, { owner }));
afterAll(() => s()._clearDispatch(owner));

const card = { _id: D, conversation_id: "c1", status: "pending", question: "Ship it?", options: [{ label: "Ship" }], created_at: 1 };
const detail = (decision: any) => ({ _id: decision._id, decision, doc: null, ladder: [], asked_users: [] }) as any;

it("the opened detail brings a held list row up to date, and keeps what only the list feed sends", () => {
  const stale = { ...card, in_queue: true, problem_severity: 7, passed_to: { by: "u2", id: "u1", kind: "user" } };
  useInboxStore.setState({ currentUser: { _id: "u1" }, sessionDecisions: { [D]: stale }, decisionDetails: {}, pending: {} } as any);
  syncDecisionDetails([detail({ ...card, question: "Ship it today?", passed_to: { by: "u2", id: "u1", kind: "user", at: 5 } }), detail({ ...card, _id: OTHER })]);
  const row = s().sessionDecisions[D];
  expect(row).toMatchObject({ question: "Ship it today?", in_queue: true, problem_severity: 7, passed_to: { by: "u2", id: "u1", kind: "user" } });
  expect(row.passed_to.at).toBeUndefined();
  expect(s().sessionDecisions[OTHER]).toBeUndefined();
  expect(s().decisionDetails[OTHER]).toBeDefined();
});

it("an unchanged detail push leaves the list row as it was", () => {
  const before = s().sessionDecisions[D];
  syncDecisionDetails([detail({ ...card, question: before.question })]);
  expect(s().sessionDecisions[D]).toBe(before);
});
