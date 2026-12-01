import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-104049: a `cast decide` card whose context rests on a table the agent
// posted just before it ("the full table is in my message above this card").
// The sheet is drawn over the thread (absolute inset-0) and makes it inert, so
// that message has to be readable from inside the sheet, or the person decides
// without the facts the decision rests on.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

import { SessionDecisionCard } from "../../SessionDecisionCard";
import { useInboxStore } from "../../../store/inboxStore";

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

const asked = Date.now() - 60_000;
const table = [
  "| Person | What's actually stuck | Proposed step |",
  "| --- | --- | --- |",
  "| Silvia Marabese (BEMA, 3%) | We told her about an importer in western India | Send the intro |",
  "| Iskender | Waiting on our reply | Answer him |",
].join("\n");

const item: any = {
  key: "decide:d1",
  source: "decide",
  conversationId: "c1",
  decisionId: "d1",
  question: "Go on all eleven counterparts, or only some?",
  contextMd: "I would go on all of it. The full person-by-person table is in my message above this card.",
  options: [
    { label: "Go on all of it", description: "approach every counterpart" },
    { label: "Only the stuck ones", description: "leave the rest" },
  ],
  blocking: true,
  createdAt: asked,
};

test("the sheet shows the agent message posted just before the decision", async () => {
  useInboxStore.setState({
    messages: {
      c1: [
        { _id: "m1", role: "user", content: "where do the deals stand?", timestamp: asked - 120_000 },
        { _id: "m2", role: "assistant", content: `Here is where each counterpart stands:\n\n${table}`, timestamp: asked - 5_000 },
      ],
    },
  } as any);

  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={item} stepper={null} /></MemoryRouter>));

  const sheet = pane.querySelector(".decision-sheet");
  expect(sheet).not.toBeNull();
  // The table the context points at is readable without leaving the sheet.
  expect(sheet!.textContent).toContain("Silvia Marabese");
  expect(sheet!.textContent).toContain("importer in western India");

  await act(() => root.unmount());
});

test("with no agent message before the ask, the sheet draws no such section", async () => {
  useInboxStore.setState({
    messages: {
      c1: [
        { _id: "m1", role: "user", content: "where do the deals stand?", timestamp: asked - 120_000 },
        // Said after the ask: not what the card rests on.
        { _id: "m3", role: "assistant", content: "Waiting on your answer.", timestamp: asked + 5_000 },
      ],
    },
  } as any);

  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={item} stepper={null} /></MemoryRouter>));

  const sheet = pane.querySelector(".decision-sheet");
  expect(sheet).not.toBeNull();
  expect(sheet!.querySelector("[data-decision-preceding]")).toBeNull();
  expect(sheet!.textContent).not.toContain("Waiting on your answer.");

  await act(() => root.unmount());
});
