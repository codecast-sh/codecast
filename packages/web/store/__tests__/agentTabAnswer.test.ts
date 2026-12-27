// The recorded route of an answer, as the app sends it (convex lib/answerRoute.ts).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { AGENT_TAB_KEY } from "../../lib/desktopHandoff";
import { applyDispatchFailure, makeDispatchBinding } from "../../lib/dispatchBinding";
import { useInboxStore } from "../inboxStore";

const s = () => useInboxStore.getState() as any;
const D = "d".repeat(32);
const flush = () => new Promise((r) => setTimeout(r, 20));
const owner = {};
let calls: any[] = [];
let refusal: Error | null = null;
let driven = false;
const before = (globalThis as any).sessionStorage;
const sent = (action: string) => calls.filter((c) => c.action === action);
const markSent = (action: string) => sent(action).map((c) => c.patches?.session_decisions?.[D]?.answered_by ?? null);
const MARK = { kind: "user", id: "u1", agent_tab: true };

beforeAll(() => {
  (globalThis as any).sessionStorage = { getItem: (k: string) => (k === AGENT_TAB_KEY && driven ? "1" : null), setItem() {}, removeItem() {} };
  s()._setDispatch(makeDispatchBinding(async (call: any) => {
    calls.push(call);
    if (refusal && call.action === "answerDecision") throw refusal;
    return null;
  }), { owner });
});
afterAll(() => {
  s()._clearDispatch(owner);
  (globalThis as any).sessionStorage = before;
});
beforeEach(() => {
  calls = [];
  refusal = null;
  driven = true;
  useInboxStore.setState({
    currentUser: { _id: "u1" }, pending: {},
    sessionDecisions: { [D]: { _id: D, conversation_id: "c1", status: "pending", question: "Which flowers?", options: [{ label: "Ship" }, { label: "Revise" }, { label: "Drop" }], created_at: 1, blocking: true } },
  } as any);
});

test("an answer with a route is sent with it", async () => {
  s().answerDecision(D, { index: 1 });
  await flush();
  expect(markSent("answerDecision")).toEqual([MARK]);
  expect(sent("sendMessage")).toHaveLength(0);
  expect(s().sessionDecisions[D]).toMatchObject({ status: "answered", answered_by: MARK });
});

test("a changed answer is sent with its route", async () => {
  s().answerDecision(D, { index: 1 });
  await flush();
  s().answerDecision(D, { index: 0 });
  await flush();
  expect(markSent("answerDecision")).toEqual([MARK, MARK]);
  expect(sent("sendMessage")).toHaveLength(0);
});

test("a dismissal and every action that answers a card send the route", async () => {
  s().startShip({ kind: "task", id: "t".repeat(32) }, "ship-1", D);
  await flush();
  expect(markSent("startShip")).toEqual([MARK]);
  expect(sent("startShip")[0].result).toEqual({ agent: true });
  s().respondToGate("r".repeat(32), "S");
  s().resolveExpectationProposal("j".repeat(32), "xp-1", "apply");
  await flush();
  expect([sent("respondToGate")[0].result, sent("resolveExpectationProposal")[0].result]).toEqual([{ agent: true }, { agent: true }]);
  useInboxStore.setState({ sessionDecisions: { [D]: { ...s().sessionDecisions[D], status: "pending", answered_by: undefined } }, pending: {} } as any);
  s().answerDecision(D, { dismiss: true });
  await flush();
  expect(markSent("answerDecision")).toEqual([MARK]);
});

test("an answer without a route is as before", async () => {
  driven = false;
  s().answerDecision(D, { index: 1 });
  await flush();
  expect(markSent("answerDecision")).toEqual([null]);
  expect(sent("sendMessage")).toHaveLength(1);
  s().startShip({ kind: "task", id: "t".repeat(32) }, "ship-2");
  await flush();
  expect(sent("startShip")[0].result ?? null).toBeNull();
});

test("a refused answer sends nothing", async () => {
  refusal = new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: Only Ada answers this approval card, in person");
  s().answerDecision(D, { index: 0 });
  await flush();
  applyDispatchFailure("answerDecision", refusal, [D, { index: 0 }]);
  await flush();
  expect(sent("sendMessage")).toHaveLength(0);
  s().syncTable("sessionDecisions", [{ ...s().sessionDecisions[D], status: "pending", answer_index: undefined, resolved_at: undefined, answered_by: undefined }], { isDelta: true });
  expect([s().sessionDecisions[D].status, s().sessionDecisions[D].answered_by]).toEqual(["pending", undefined]);
});
