// The docs page of a plan reads its review the way the plan's page does (usePlanDocReview): the card, and while there is
// one the plan's row with the round's text and the hash a press names. Without a card it asks the server for nothing more.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });

const asked: Array<string | undefined> = [];
const realPlans = { ...(await import("../useSyncPlans")) };
const realQuery = { ...(await import("../useQueryNoThrow")) };
mock.module("../useSyncPlans", () => ({ ...realPlans, usePlanDetail: (ref: string | undefined) => { asked.push(ref); return ref ? { _id: ref, doc_round_hash: "h2", doc_content: "# Round two" } : undefined; } }));
mock.module("../useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined }) }));
afterAll(() => { mock.module("../useSyncPlans", () => realPlans); mock.module("../useQueryNoThrow", () => realQuery); });
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { usePlanDocReview } = await import("../useSyncPlanReview");

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOC = "jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
let seen: ReturnType<typeof usePlanDocReview> | undefined;
function Probe() {
  seen = usePlanDocReview(PLAN, DOC);
  return null;
}

beforeEach(() => {
  asked.length = 0;
  seen = undefined;
});

test("a plan with a waiting card gives the page its review, the round's hash and its text", async () => {
  useInboxStore.setState({ sessionDecisions: { sd1: { _id: "sd1", status: "pending", conversation_id: "k17x", plan_review: { plan_id: PLAN, round: 2, hash: "h2" } } } } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(<Probe />));
  expect(seen?.review).toMatchObject({ round: 2, standing: "waiting" });
  expect(seen?.shownHash).toBe("h2");
  expect(seen?.roundText).toBe("# Round two");
  expect(asked.at(-1)).toBe(PLAN);
  await act(() => root.unmount());
});

test("a plan nobody asked to review has no bar and loads no plan page", async () => {
  useInboxStore.setState({ sessionDecisions: {} } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(<Probe />));
  expect(seen?.review).toBeNull();
  expect(seen?.shownHash).toBeUndefined();
  expect(asked.every((r) => r === undefined)).toBe(true);
  await act(() => root.unmount());
});
