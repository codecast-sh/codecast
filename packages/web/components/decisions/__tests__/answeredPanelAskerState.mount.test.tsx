import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-104834: once a person answers, the decision page's answer section showed
// only the recorded answer and who gave it. Nothing said whether the asking
// agent got the answer or what it is doing now, so people clicked the dead
// header and left for the conversation to check. The answered panel must
// carry the asking session itself: a way into it, whether it is running or
// idle, and whether the answer reached it.
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useMutation: () => async () => null, useQuery: () => undefined, useQueries: () => ({}) }));
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));

import { useInboxStore } from "../../../store/inboxStore";
import { DecisionAnswerPanel } from "../DecisionAnswering";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions/sd-5430" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(ui));
  return { container, unmount: () => act(() => root.unmount()) };
}

const now = Date.now();
// An answered single-choice decision with no change card (sd-5430's shape).
const decision: any = {
  _id: "d-5430", short_id: "sd-5430", conversation_id: "c-asker", kind: "single", status: "answered",
  question: "Should I fix DNS on the CI runner cluster now?",
  options: [{ label: "Fix it now" }, { label: "Wait" }], answer_index: 0,
  session_title: "EKS runner monitoring", project_path: "/Users/x/src/infra",
  created_at: now - 20 * 3600_000, resolved_at: now - 5_000,
};
const detail: any = { asked_users: [], ladder: [], grant_offer: null };
// The answering state as useDecisionAnswering hands it to the panel once answered.
const a: any = { pending: false, outcome: null, changeable: false, canReopen: false, scope: null, closedWords: null, answeredByLine: "Answered by Jason Benn just now", heldNote: null, holderLine: "", rec: null };

function setAsker(status: string) {
  useInboxStore.setState((s: any) => ({
    sessions: { ...s.sessions, "c-asker": { _id: "c-asker", title: "EKS runner monitoring", project_path: "/Users/x/src/infra", status, updated_at: now } },
    sessionDecisions: { ...s.sessionDecisions, [decision._id]: decision },
  }));
}

beforeEach(() => setAsker("running"));

test("the answered panel opens the asking session in one click", async () => {
  const { container, unmount } = await mount(<DecisionAnswerPanel decision={decision} detail={detail} answerable a={a} keys={false} />);
  // The answer itself still shows.
  expect(container.textContent).toContain("Fix it now");
  const link = container.querySelector('a[href="/conversation/c-asker"]');
  expect(link).not.toBeNull();
  unmount();
}, 30_000);

test("the answered panel says what the asking agent is doing now, and it follows the session live", async () => {
  const running = await mount(<DecisionAnswerPanel decision={decision} detail={detail} answerable a={a} keys={false} />);
  const runningText = running.container.textContent ?? "";
  running.unmount();
  setAsker("idle");
  const idle = await mount(<DecisionAnswerPanel decision={decision} detail={detail} answerable a={a} keys={false} />);
  const idleText = idle.container.textContent ?? "";
  idle.unmount();
  expect(runningText).toMatch(/running|working/i);
  expect(idleText).toMatch(/idle|stopped|waiting/i);
  expect(runningText).not.toBe(idleText);
});

test("the answered panel says whether the answer reached the asking agent", async () => {
  const { container, unmount } = await mount(<DecisionAnswerPanel decision={decision} detail={detail} answerable a={a} keys={false} />);
  expect(container.textContent ?? "").toMatch(/received|delivered|reached|waiting to be delivered|not delivered|resumed/i);
  unmount();
});
