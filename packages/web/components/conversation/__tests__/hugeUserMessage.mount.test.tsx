// ct-111479: a user message of 418,000 characters, sent before large pastes
// became files, opens without laying out its whole body. The row draws a
// bounded prefix behind its clip, and Expand draws all of it.
// Run: bun test components/conversation/__tests__/hugeUserMessage.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: undefined, // useOverflows then reads scrollHeight once
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T) => T = (React as any).act;
const { useInboxStore } = await import("../../../store/inboxStore");
const { UserPrompt } = await import("../blocks/turnBlocks");

// jsdom lays nothing out: report every element as taller than the clip.
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollHeight", { configurable: true, get() { return 100_000; } });

const CONV = "hugeuserconv".padEnd(32, "0");
const line = "2026-12-14T05:39:00.000Z INFO worker processed batch id=4821 rows=1000 took=12ms\n";
const huge = line.repeat(Math.ceil(418_000 / line.length)).slice(0, 418_000);

test("a 418k-character user message draws a bounded prefix, and Expand draws it whole", () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, sessions: {}, conversations: {}, pending: {}, pendingMessages: {} } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const t0 = performance.now();
  act(() => root.render(<MemoryRouter><UserPrompt content={huge} timestamp={Date.now()} messageId="huge-1" conversationId={CONV as any} /></MemoryRouter>));
  const firstPaint = performance.now() - t0;
  const prose = () => host.querySelector("[data-cc-prose]")!.textContent!.length;
  expect(prose()).toBeGreaterThan(1000);
  expect(prose()).toBeLessThanOrEqual(20_000);
  console.log(`first render of the 418k-character row: ${firstPaint.toFixed(0)}ms`);

  const expand = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Expand")!;
  expect(expand).toBeTruthy();
  act(() => { expand.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  expect(prose()).toBeGreaterThan(400_000);
  act(() => root.unmount());
  host.remove();
});
