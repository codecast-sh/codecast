import { afterAll, beforeAll, expect, it } from "bun:test";
import { reexplainText } from "@codecast/shared/contracts/decisionReexplain";
import { useInboxStore } from "../inboxStore";
import { syncDecisionDetails } from "../../hooks/useSyncDecisionDetail";

// A decision is held as a list row (sessionDecisions, its one home) and, once opened, as a detail. On the decision
// page the list row's feed is not mounted, so the detail feed keeps the row current: the page and every other
// reader of the row see the rewrite that landed, and Original marks that rewrite, at once.
const s = () => useInboxStore.getState() as any;
const D = "f".repeat(32);
const OTHER = "e".repeat(32);
const owner = {};
beforeAll(() => s()._setDispatch(async () => null, { owner }));
afterAll(() => s()._clearDispatch(owner));

const card = { _id: D, conversation_id: "c1", status: "pending", question: "Ship it?", options: [{ label: "Ship" }], created_at: 1 };
const detail = (decision: any) => ({ _id: decision._id, decision, doc: null, ladder: [], asked_users: [] }) as any;

it("the opened detail brings a held list row up to date, and keeps what only the list feed sends", () => {
  const stale = { ...card, reexplain: { client_id: "r1", style: "again", status: "pending", at: 1 }, in_queue: true, problem_severity: 7, passed_to: { by: "u2", id: "u1", kind: "user" } };
  useInboxStore.setState({ currentUser: { _id: "u1" }, sessionDecisions: { [D]: stale }, decisionDetails: {}, pending: {} } as any);
  const landed = { client_id: "r2", style: "simpler", status: "done", at: 2, text: "Plain words." };
  syncDecisionDetails([detail({ ...card, reexplain: landed, passed_to: { by: "u2", id: "u1", kind: "user", at: 5 } }), detail({ ...card, _id: OTHER })]);
  const row = s().sessionDecisions[D];
  expect(row.reexplain).toEqual(landed);
  expect(row).toMatchObject({ in_queue: true, problem_severity: 7, passed_to: { by: "u2", id: "u1", kind: "user" } });
  expect(row.passed_to.at).toBeUndefined();
  expect(s().sessionDecisions[OTHER]).toBeUndefined();
  expect(s().decisionDetails[OTHER]).toBeDefined();

  void s().restoreDecisionContext(D);
  expect(s().sessionDecisions[D].reexplain_off).toBe("r2");
  expect(reexplainText(s().sessionDecisions[D])).toBeNull();
});

it("an unchanged detail push leaves the list row as it was", () => {
  const before = s().sessionDecisions[D];
  syncDecisionDetails([detail({ ...card, reexplain: before.reexplain })]);
  expect(s().sessionDecisions[D]).toBe(before);
});

it("a list feed's push that changes only the viewer's rewrite reaches the row", () => {
  const asking = { ...card, _id: OTHER, reexplain: { client_id: "r3", style: "again", status: "pending", at: 3 } };
  useInboxStore.setState({ sessionDecisions: { [OTHER]: asking } } as any);
  const landed = { ...asking.reexplain, status: "done", text: "Landed." };
  s().syncTable("sessionDecisions", [{ ...asking, reexplain: landed }], { isDelta: true });
  expect(reexplainText(s().sessionDecisions[OTHER])).toBe("Landed.");
});
