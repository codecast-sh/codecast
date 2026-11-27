import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// An answer typed in your own words to a question the session asked from its
// terminal (source "ask", no decision row) must survive the card unmounting:
// leaving the page and coming back finds the text where it was left, the way
// a `cast decide` ask's typed answer does (ct-102632).
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));

import { SessionDecisionCard } from "../../SessionDecisionCard";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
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

const terminalAsk: any = {
  key: "ask:c9:tool1",
  source: "ask",
  conversationId: "c9",
  question: "Which release cadence should we use?",
  options: [
    { label: "Weekly", description: "every Monday" },
    { label: "On demand", description: "when a fix lands" },
  ],
  blocking: true,
};

async function mount() {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={terminalAsk} stepper={null} /></MemoryRouter>));
  return { pane, unmount: () => act(() => root.unmount()) };
}

async function openOwnWords(pane: HTMLElement) {
  let box = pane.querySelector("textarea");
  if (box) return box;
  const open = [...pane.querySelectorAll("button")].find((b) => b.textContent?.includes("answer in your own words"));
  expect(open).toBeDefined();
  await act(() => { open!.click(); });
  box = pane.querySelector("textarea");
  expect(box).not.toBeNull();
  return box!;
}

test("a typed answer to a terminal ask is still there after the card unmounts and remounts", async () => {
  const typed = "Neither: ship on demand while the fleet is small, move to weekly once a second team depends on it.";
  const first = await mount();
  const box = await openOwnWords(first.pane);
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(() => { setValue.call(box, typed); box.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  expect((first.pane.querySelector("textarea") as HTMLTextAreaElement).value).toBe(typed);

  // Leaving the page unmounts the card.
  await first.unmount();

  // Coming back: the text is where it was left.
  const second = await mount();
  const again = await openOwnWords(second.pane);
  expect(again.value).toBe(typed);
  await second.unmount();
});
