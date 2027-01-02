import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// A plan review's card, wherever a decision's answers are drawn (the decision page's controls and panel, the compact card in the queue
// and a line's Awaiting station): Open, which goes to the plan's page, and Dismiss. Its options are not answers there.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
const realConvexUrl = { ...(await import("../../../lib/convexUrl")) };
mock.module("../../../lib/convexUrl", () => ({ ...realConvexUrl, CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
const realNoThrow = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...realNoThrow, useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realPerms = { ...(await import("../../../hooks/useSyncPendingPermissions")) };
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ ...realPerms, usePendingPermissions: () => undefined }));
const realJump = { ...(await import("../../../hooks/useJumpToDecisionAsk")) };
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ ...realJump, useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
const realEmbed = { ...(await import("../../PublishedPageEmbed")) };
mock.module("../../PublishedPageEmbed", () => ({ ...realEmbed, PublishedPageEmbed: () => null }));
// Spread the real module: bun shares this mock with every later file in a run.
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
// Wraps the real renderer rather than replacing it: bun shares this mock with every later file in a run, and those read real markdown.
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  FocusEvent: dom.window.FocusEvent,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here — after the globals above — not as a static import.
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { DecisionCompactCard } = await import("../DecisionCompactCard");
const { DecisionAnswerControls } = await import("../DecisionAnswerControls");

const convex = offlineConvexClient("https://example.convex.cloud");
afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter>{ui}</MemoryRouter></ConvexProvider>));
  return { container, unmount: () => act(() => root.unmount()) };
}


const plan: any = {
  _id: "dp1", short_id: "sd-7", conversation_id: "c1", session_id: "s1", question: "Review plan: Rollout, round 1", blocking: true, status: "pending", kind: "single",
  created_at: Date.now() - 60_000, options: [{ label: "Approve", description: "Start on this text" }, { label: "Request changes", description: "Send every note to the session" }],
  plan_review: { plan_id: "p9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", round: 1, hash: "h1" },
};
const press = (key: string) => act(() => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true })); });
const labels = (el: HTMLElement) => Array.from(el.querySelectorAll("button, a")).map((b) => (b.textContent ?? "").trim());

test("the controls offer Open to the plan's page and Dismiss, no option, and the digit keys answer nothing", async () => {
  const answers: any[] = [];
  const { container, unmount } = await mount(<DecisionAnswerControls decision={plan} onAnswer={(a) => answers.push(a)} onDismiss={() => answers.push({ dismiss: true })} keys />);
  expect(container.querySelector("[data-option]")).toBeNull();
  expect(labels(container)).toEqual(["Open", "Dismiss"]);
  expect(container.querySelector("a")!.getAttribute("href")).toBe("/plans/p9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  await press("1");
  await press("2");
  expect(answers).toEqual([]);
  await act(() => { (Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Dismiss") as HTMLElement).click(); });
  expect(answers).toEqual([{ dismiss: true }]);
  unmount();
});

test("the queue's compact card draws the same, with no option to press", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={plan} />);
  expect(container.querySelector("[data-option]")).toBeNull();
  expect(container.querySelector("[data-plan-card-open]")).not.toBeNull();
  expect(labels(container)).not.toContain("Approve");
  expect(labels(container)).not.toContain("Request changes");
  unmount();
});

test("an ordinary card still offers its options", async () => {
  const { container, unmount } = await mount(<DecisionAnswerControls decision={{ ...plan, plan_review: undefined }} onAnswer={() => {}} />);
  expect(container.querySelector("[data-option]")).not.toBeNull();
  expect(container.querySelector("[data-plan-card-open]")).toBeNull();
  unmount();
});
