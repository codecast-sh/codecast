import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// A decision card links to the session that owns it (the server's decisionOwner,
// which is not always the asker), and the click opens that session at the ask
// (useJumpToDecisionAsk), where the person talks to it.
// Inside the session's own pane the link is left out: its composer is right there.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
const jumps: any[] = [];
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: (...args: any[]) => async () => { jumps.push(args); return true; }, locateDecisionAsk: async () => null }));

import { useInboxStore } from "../../../store/inboxStore";
import { DecisionCompactCard } from "../DecisionCompactCard";
import { DecisionHomeSessionContext } from "../../../lib/decisionHomeSession";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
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

beforeEach(() => {
  jumps.length = 0;
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Ashot" },
    sessionDecisions: { d1: decision },
    sessions: { c1: { _id: "c1", title: "Fix the cart" } },
    decisionThreads: {},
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

test("the card links to the session that asked, and the click opens it at the ask", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={decision} />);
  const link = container.querySelector<HTMLAnchorElement>("[data-decision-open-session]")!;
  expect(link).not.toBeNull();
  expect(link.getAttribute("href")).toBe("/conversation/c1");
  expect(link.textContent).toBe("Open Fix the cart");
  // No comment thread on the card; its only text box is the free answer, which goes to the agent.
  expect(container.querySelector("[data-comment-thread]")).toBeNull();
  expect([...container.querySelectorAll("textarea")].map((t) => t.getAttribute("placeholder"))).toEqual(["Answer in your own words; this goes to the agent as a message."]);
  await act(async () => { link.click(); });
  expect(jumps).toEqual([["c1", "d1", "Ship the cart fix?"]]);
  await unmount();
});

test("inside the session's own pane the card draws no link to it", async () => {
  const { container, unmount } = await mount(<DecisionHomeSessionContext.Provider value="c1"><DecisionCompactCard decision={decision} /></DecisionHomeSessionContext.Provider>);
  expect(container.querySelector("[data-decision-open-session]")).toBeNull();
  await unmount();
});

test("when the server names another owner (a run's starter, a lead), the link opens that session, not the asker", async () => {
  useInboxStore.setState({
    decisionThreads: { d1: { _id: "d1", owner: { conversation_id: "c9", name: "Head of Funnel", via: "lead" } } },
  } as any);
  const { container, unmount } = await mount(<DecisionCompactCard decision={decision} />);
  const link = container.querySelector<HTMLAnchorElement>("[data-decision-open-session]")!;
  expect(link.getAttribute("href")).toBe("/conversation/c9");
  expect(link.textContent).toBe("Open Head of Funnel");
  // The ask is in the asker's transcript, so the owner's session opens without a scroll target.
  await act(async () => { link.click(); });
  expect(jumps).toEqual([["c9", undefined, ""]]);
  await unmount();
});
