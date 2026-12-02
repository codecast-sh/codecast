import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-104838: on the decision queue, a card's "asked N ago" line promises
// "Go to the ask in the conversation". Pressing it must hand the pane back to
// the thread, as it does in a plain session view; a sheet that stays full
// size keeps the thread covered and inert, so the jump shows nothing.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));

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

const item: any = {
  key: "decide:d1",
  source: "decide",
  conversationId: "c1",
  decisionId: "d1",
  question: "Are you joining the 15-minute candidate video calls?",
  contextMd: "Three candidates booked for tomorrow.",
  options: [{ label: "Yes" }, { label: "No" }],
  blocking: true,
  createdAt: Date.now() - 22 * 3600_000,
};

async function mountInPane(stepper: any) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={item} stepper={stepper} /></MemoryRouter>));
  return { host, unmount: () => act(() => root.unmount()) };
}

async function pressAsked(host: HTMLElement) {
  const asked = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.title === "Go to the ask in the conversation");
  expect(asked).toBeDefined();
  expect(asked!.textContent).toContain("asked 22h ago");
  await act(async () => { asked!.click(); await new Promise((r) => setTimeout(r, 0)); });
}

test("guard: in a session view, pressing \"asked N ago\" folds the sheet so the thread shows", async () => {
  const { host, unmount } = await mountInPane(null);
  expect(host.querySelector(".decision-sheet")).not.toBeNull();
  await pressAsked(host);
  expect(host.querySelector(".decision-sheet")).toBeNull();
  unmount();
});

test("on the decision queue, pressing \"asked N ago\" hands the pane back to the thread instead of leaving the full sheet over it", async () => {
  const stepper: any = { position: 1, total: 2, onDone: () => {}, onSkip: () => {}, onPrev: () => {}, onExit: () => {} };
  const { host, unmount } = await mountInPane(stepper);
  expect(host.querySelector(".decision-sheet")).not.toBeNull();
  await pressAsked(host);
  // The full sheet (absolute inset-0 over the thread) must be gone, so the scrolled-to ask is visible.
  expect(host.querySelector(".decision-sheet")).toBeNull();
  unmount();
});
