import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-102378: "Discuss with <agent>" on a decision promises a conversation with
// that agent. One press opens it (selects the agent's session), with nothing
// typed or sent, and a decision with no session to open never shows the label.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));

import { useInboxStore } from "../../../store/inboxStore";
import { DecisionCompactCard } from "../DecisionCompactCard";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/threads" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

const T = 1_800_000_000_000;
const decision: any = {
  _id: "d1", short_id: "sd-9", conversation_id: "c1", session_id: "s1", question: "Ship the cart fix?",
  options: [{ label: "Ship" }, { label: "Revise" }], blocking: true, status: "pending", kind: "single", created_at: T,
};
const sent: any[] = [];
const navigated: string[] = [];

beforeEach(() => {
  sent.length = 0;
  navigated.length = 0;
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Ashot" },
    currentSessionId: "other",
    decisionComments: {},
    sessionDecisions: {},
    decisionThreads: { d1: { _id: "d1", decision_short_id: "sd-9", owner: { conversation_id: "c1", name: "Agent Quality lead", via: "asker" } } },
    commentOnDecision: async (...args: any[]) => { sent.push(["comment", ...args]); return { ok: true }; },
    askDecisionSession: async (...args: any[]) => { sent.push(["ask", ...args]); return { ok: true }; },
    requestNavigate: (id: string) => { navigated.push(id); },
  } as any);
});

const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const convex = offlineConvexClient("https://example.convex.cloud");
async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter>{ui}</MemoryRouter></ConvexProvider>));
  return { container, unmount: () => act(() => root.unmount()) };
}
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click(); });

test("one press of 'Discuss with' opens the agent's conversation, with nothing typed or sent", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={decision} />);
  const button = container.querySelector("[data-decision-ask]");
  expect(button?.textContent).toContain("Discuss with Agent Quality lead");
  await click(button);
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(navigated).toEqual(["c1"]);
  // A press that only navigates sends no comment and no second ask.
  expect(sent.filter((s) => s[0] === "comment")).toEqual([]);
  expect(sent.filter((s) => s[0] === "ask").length).toBeLessThanOrEqual(1);
  await unmount();
});

test("a decision with no session to open never promises a conversation", async () => {
  useInboxStore.setState({ decisionThreads: { d1: { _id: "d1", decision_short_id: "sd-9" } }, sessionDecisions: {} } as any);
  const { container, unmount } = await mount(<DecisionCompactCard decision={decision} />);
  expect(container.textContent).not.toContain("Discuss with");
  expect(container.querySelector("[data-decision-ask]")).toBeNull();
  await unmount();
});
