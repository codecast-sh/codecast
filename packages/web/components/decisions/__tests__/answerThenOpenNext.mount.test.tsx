import { afterAll, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-105778. In the one-at-a-time view the queue advances the moment an
// answer is clicked: the card for the NEXT decision takes the pane at once.
// In replay rp-35553 the person clicked an option ("File and send both now")
// and 1.8 s later a window keydown left /decisions for /inbox?s=<id> and
// opened another conversation ("Change requests v2"), one the person never
// picked. The card's "o" key opens whatever card is mounted, so a key meant
// for the decision just answered opens the session of the one that replaced
// it. A key arriving right after an answer must not open the replacing
// decision's conversation.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

// Every session open goes through useOpenSession (off the inbox: leave for
// /inbox?s=<id>). Record the ids it is asked to open.
const opened: string[] = [];
const realOpen = { ...(await import("../../../hooks/useOpenSession")) };
mock.module("../../../hooks/useOpenSession", () => ({ ...realOpen, useOpenSession: () => (id: string) => { opened.push(id); } }));

import { SessionDecisionCard } from "../../SessionDecisionCard";

import { closeDomWindow } from "../../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions?mode=step" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const ANSWERED = "convansweredaaaaaaaaaaaaaaaaaaaa";
const NEXT = "convnextbbbbbbbbbbbbbbbbbbbbbbbb";
const item = (id: string, conversationId: string, question: string): any => ({
  key: `decide:${id}`,
  source: "decide",
  conversationId,
  decisionId: id,
  question,
  options: [{ label: "File and send both now", description: "Two fix runs start under your name" }, { label: "Wait" }],
  blocking: true,
  createdAt: Date.now() - 60_000,
});

// The stepper as DecisionQueue builds it: answering advances to the next
// decision, whose conversation pane (keyed by conversation) takes the stage.
function Stepper() {
  const queue = [item("a", ANSWERED, "Send both fix runs now?"), item("b", NEXT, "Which change request first?")];
  const [at, setAt] = useState(0);
  const current = queue[at]!;
  const stepper: any = { position: at + 1, total: queue.length - at, item: current, onDone: () => setAt((i) => i + 1), onSkip: () => {}, onExit: () => {} };
  return <div data-on={current.conversationId}><SessionDecisionCard key={current.conversationId} item={current} stepper={stepper} /></div>;
}

test("a key right after answering does not open the conversation of the decision that took the answered one's place", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><Stepper /></MemoryRouter>));
  expect(pane.querySelector("[data-on]")!.getAttribute("data-on")).toBe(ANSWERED);

  // Click the first option: the answer, and the queue advances.
  const option = pane.querySelector("[data-option]") as HTMLElement;
  expect(option?.textContent).toContain("File and send both now");
  await act(() => { option.click(); });
  expect(pane.querySelector("[data-on]")!.getAttribute("data-on")).toBe(NEXT);

  // 1.8 s later, as in the replay, a key reaches the window.
  await act(async () => { await new Promise((r) => setTimeout(r, 1800)); });
  await act(() => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true })); });

  expect(opened).not.toContain(NEXT);
  await act(() => root.unmount());
});
