// ct-105437: reusing wording from an earlier message of the person's own.
// A person mid-reply who wants a phrase from a message they sent earlier
// selects it and quotes it into the reply, the same way they quote an agent's
// reply (the floating "Quote into reply" toolbar and the `r` key both go
// through quoteSelectionIntoReply). Today the resolver only accepts selections
// inside an agent's reply body, so the person's own words can't be quoted and
// they leave the composer to scroll, copy and find their way back.
// Run: bun test components/conversation/__tests__/quoteOwnMessage.mount.test.tsx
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
  ShadowRoot: dom.window.ShadowRoot,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
// jsdom lays nothing out; give a selection a box the way a browser would.
(dom.window.Range.prototype as any).getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 16, right: 110, bottom: 36, x: 10, y: 20 });
(dom.window.Range.prototype as any).getClientRects = () => [];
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
const { quoteSelectionIntoReply } = await import("../../../lib/quoteSelection");

const CONV = "quoteownconv".padEnd(32, "0");
const WORDING = "pick ADR vs home price, automaker finance debt, Porsche shares";

test("a phrase selected in the person's own earlier message quotes into the reply", () => {
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, session_id: "s-q", agent_type: "claude_code", title: "Charts", message_count: 2, updated_at: Date.now() } },
    conversations: {},
    pending: {},
    pendingMessages: {},
  } as any);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <MemoryRouter><UserPrompt content={`Next round: ${WORDING}.`} timestamp={Date.now() - 60_000} messageId="um-1" conversationId={CONV as any} /></MemoryRouter>,
  ));

  // Select the phrase inside the rendered message, as a mouse drag would.
  const walker = document.createTreeWalker(host, dom.window.NodeFilter.SHOW_TEXT);
  let textNode: Text | null = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if ((n.textContent ?? "").includes(WORDING)) { textNode = n as Text; break; }
  }
  expect(textNode).not.toBeNull();
  const start = textNode!.textContent!.indexOf(WORDING);
  const range = document.createRange();
  range.setStart(textNode!, start);
  range.setEnd(textNode!, start + WORDING.length);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  expect(sel.toString()).toBe(WORDING);

  const quoted = quoteSelectionIntoReply(CONV);
  expect(quoted).toBe(true);
  const comments = (useInboxStore.getState() as any).reviewComments?.[CONV] ?? [];
  expect(JSON.stringify(comments)).toContain(WORDING);

  act(() => root.unmount());
  host.remove();
});
