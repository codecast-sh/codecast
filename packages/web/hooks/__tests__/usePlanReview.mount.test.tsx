// The plan page reads its review through usePlanReview. It subscribes to a signature of this plan's own cards, so a change
// to any other decision of the store wakes nothing, and a change to the plan's own card does.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { usePlanReview } = await import("../useSyncPlanReview");

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const card = (id: string, over: Record<string, unknown> = {}) => ({ _id: id, status: "pending", conversation_id: "k17x", plan_review: { plan_id: PLAN, round: 1, hash: "h1" }, ...over });
let renders = 0;
let seen: string | undefined;
function Probe() {
  const review = usePlanReview(PLAN);
  renders += 1;
  seen = review ? `${review.round}:${review.standing}` : undefined;
  return null;
}

beforeEach(() => {
  renders = 0;
  useInboxStore.setState({ sessionDecisions: { sd1: card("sd1"), other: { _id: "other", status: "pending", conversation_id: "k18x" } } } as any);
});

test("another decision changing wakes nothing, and this plan's own card does", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(<Probe />));
  expect(seen).toBe("1:waiting");
  const first = renders;
  await act(() => { useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, other: { ...s.sessionDecisions.other, status: "answered" }, extra: { _id: "extra", status: "pending", conversation_id: "k19x" } } })); });
  expect(renders).toBe(first);
  await act(() => { useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, sd1: { ...s.sessionDecisions.sd1, status: "answered", answer_index: 0 } } })); });
  expect(renders).toBeGreaterThan(first);
  expect(seen).toBe("1:approved");
  await act(() => root.unmount());
});
