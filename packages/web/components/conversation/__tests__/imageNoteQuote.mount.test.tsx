// A note pinned on a picture from the transcript (not one attached to the
// send) quotes that picture by its address as a markdown image,
// `![image](href) at x=…` (lib/quoteFormat imageQuoteText). The sender's own
// message must draw that picture, not the broken `!(href)` text left when the
// bubble's `[image]` strip eats the image's alt text (ct-108575).
// Run: bun test components/conversation/__tests__/imageNoteQuote.mount.test.tsx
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
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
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
const { formatPendingComments } = await import("../../../lib/quoteFormat");

const CONV = "imagenoteconv".padEnd(32, "0");
const HREF = "https://convex.codecast.sh/api/storage/7655ee0c-420a-48ef-ab91-7b1ea22372a6";

test("a note pinned on a transcript picture draws the picture in the sender's own message, not '!(url) at x=…'", () => {
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, session_id: "s-img", agent_type: "claude_code", title: "Notes", message_count: 1, updated_at: Date.now() } },
    conversations: {}, pending: {}, pendingMessages: {},
  } as any);
  // The message exactly as the composer sends it.
  const content = formatPendingComments([{
    id: "c1", quote: "", body: "this button is misaligned",
    image: { src: HREF, href: HREF, point: { x: 103 / 1280, y: 523 / 800 }, width: 1280, height: 800 },
  }]);
  expect(content).toContain(`![image](${HREF})`);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <MemoryRouter><UserPrompt content={content} timestamp={Date.now()} messageId="m-1" conversationId={CONV as any} /></MemoryRouter>,
  ));
  const text = host.textContent ?? "";
  const imgs = [...host.querySelectorAll("img")].map((i) => i.getAttribute("src"));
  act(() => root.unmount());
  host.remove();

  expect(text).toContain("this button is misaligned");
  expect(text).not.toContain(`!(${HREF})`);
  expect(imgs).toContain(HREF);
});
