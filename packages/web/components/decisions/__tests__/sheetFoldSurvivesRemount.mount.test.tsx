import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// A reader cannot decide from a question and its option labels; the context
// the asker wrote is what the answer rests on. The sheet reads it whole, in
// one flow with the options after it; the fold shows the question and its
// status only, and opening it is the sheet.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
// Wraps the real renderer rather than replacing it: bun shares this mock with every later file in a run, and those read real markdown.
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

import { SessionDecisionCard } from "../../SessionDecisionCard";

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
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// ct-106035: a blocking sheet the person folded with "Read the thread" must
// stay folded when they leave the conversation and come back. Leaving
// unmounts the card; the fold has to outlive that.
const blockingItem: any = {
  key: "decide:d1", source: "decide", conversationId: "c1", decisionId: "d1",
  question: "Run the one time root seat on prod now, or wait?",
  contextMd: "Running it now seats four workspaces.",
  options: [{ label: "Run it now" }, { label: "Wait" }],
  blocking: true, createdAt: Date.now() - 60_000,
};

async function mount() {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={blockingItem} stepper={null} /></MemoryRouter>));
  return { pane, unmount: () => act(() => { root.unmount(); pane.remove(); }) };
}

test("a blocking sheet folded to read the thread comes back folded after the person leaves and returns", async () => {
  const first = await mount();
  expect(first.pane.firstElementChild!.classList.contains("decision-sheet")).toBe(true);
  const fold = Array.from(first.pane.querySelectorAll("button")).find((b) => b.textContent?.includes("Read the thread"))!;
  expect(fold).toBeDefined();
  await act(() => { fold.click(); });
  expect(first.pane.firstElementChild!.classList.contains("decision-fold")).toBe(true);
  await first.unmount(); // left for another page

  const back = await mount(); // came back to the conversation
  const card = back.pane.firstElementChild!;
  expect(card.classList.contains("decision-sheet")).toBe(false);
  expect(card.classList.contains("decision-fold")).toBe(true);
  await back.unmount();
});
