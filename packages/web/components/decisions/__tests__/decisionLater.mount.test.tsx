import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-102409: a person asked the agent to "put this decision card for later",
// then pressed dismiss, the card's only way to set it aside, which closes a
// `cast decide` row for good without telling the agent. A decision card in a
// session view must offer a way to put the decision off until later, beside
// (and distinct from) dismiss.
// Run: bun test components/decisions/__tests__/decisionLater.mount.test.tsx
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
  question: "Send the draft to the broker?",
  contextMd: "The draft is ready.",
  options: [
    { label: "Send it", description: "the broker gets it" },
    { label: "Hold it", description: "nothing goes out" },
  ],
  blocking: true,
  createdAt: Date.now() - 60_000,
};

const LATER = /\b(later|snooze|remind)\b/i;

test("a decision card in a session view offers a way to put the decision off until later, not only dismiss", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter><SessionDecisionCard item={item} stepper={null} /></MemoryRouter>));
  const controls = Array.from(pane.querySelectorAll<HTMLElement>("button, [role=button], [role=menuitem]"));
  const label = (el: HTMLElement) => `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.title ?? ""}`;
  // Dismiss is there (the card renders its set-aside row at all)…
  expect(controls.some((el) => /dismiss/i.test(el.textContent ?? ""))).toBe(true);
  // …and so must be a control that defers the decision, which dismiss is not.
  const later = controls.filter((el) => LATER.test(label(el)) && !/dismiss/i.test(el.textContent ?? ""));
  expect(later.map(label)).not.toEqual([]);
  await act(() => root.unmount());
});
