// Spinning a topic out of a long session starts from one message, not the
// whole transcript. Right-clicking an agent's reply (or your own message) must
// offer a way to start a NEW session seeded with that one message's text,
// beside "Fork from here", which copies everything up to that point. Without
// it people copy the reply by hand and paste it into a new session (ct-107413:
// a dozen trips between two sessions to carry one 41-minute-call reply over).
// Run: bun test components/conversation/__tests__/newSessionFromMessage.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  FocusEvent: dom.window.FocusEvent,
  MouseEvent: dom.window.MouseEvent,
  DocumentFragment: dom.window.DocumentFragment,
  PointerEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  DOMRect: class { x = 0; y = 0; width = 0; height = 0; top = 0; left = 0; right = 0; bottom = 0; toJSON() { return this; } static fromRect() { return new this(); } },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(async () => {
  // The menu's floating-ui positioning settles a few ticks after unmount.
  await new Promise((r) => setTimeout(r, 50));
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
const { AssistantBlock, UserPrompt } = await import("../blocks/turnBlocks");

const CONV = "seedconv".padEnd(32, "0");
const REPLY = "Here is the summary of the 41-minute call: pricing, timeline, next steps.";

useInboxStore.setState({
  sessions: { [CONV]: { _id: CONV, session_id: "s-seed", agent_type: "claude_code", title: "Deal assistant", message_count: 2, updated_at: Date.now() } },
  conversations: {},
  pending: {},
  pendingMessages: {},
} as any);

function menuItemsAfterRightClick(node: React.ReactElement, selector: string): string[] {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter>{node}</MemoryRouter>));
  const row = host.querySelector(selector) as HTMLElement;
  expect(row).not.toBeNull();
  act(() => { row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
  const items = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => (el.textContent ?? "").trim());
  act(() => root.unmount());
  host.remove();
  return items;
}

// The action may be named any way that says it starts a new session from this
// one message ("New session from this message", "Start a session with this…").
const NEW_SESSION_ITEM = /new session|start (a )?session/i;

test("right-clicking an agent's reply offers a new session seeded with just that reply, not only a fork", () => {
  const items = menuItemsAfterRightClick(
    <AssistantBlock content={REPLY} timestamp={Date.now()} messageId="m-reply" messageUuid="uuid-reply" conversationId={CONV as any} onForkFromMessage={() => {}} />,
    '[data-cc-message="assistant"]',
  );
  // The menu opened: the fork that copies the whole transcript is there.
  expect(items).toContain("Fork from here");
  // The miss: nothing starts a new session from this one message.
  expect(items.some((t) => NEW_SESSION_ITEM.test(t))).toBe(true);
});

test("right-clicking your own message offers the same new session seeded with it", () => {
  const items = menuItemsAfterRightClick(
    <UserPrompt content="Notes from the call: pricing at 40k, pilot in March." timestamp={Date.now()} messageId="m-user" messageUuid="uuid-user" conversationId={CONV as any} onForkFromMessage={() => {}} />,
    '[data-cc-message="user"]',
  );
  expect(items).toContain("Fork from here");
  expect(items.some((t) => NEW_SESSION_ITEM.test(t))).toBe(true);
});

test("choosing it opens a new-session composer seeded with that one reply, quoted under a link back to it", () => {
  useInboxStore.setState({ composes: [] } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter><AssistantBlock content={REPLY} timestamp={Date.now()} messageId="m-reply" messageUuid="uuid-reply" conversationId={CONV as any} onForkFromMessage={() => {}} /></MemoryRouter>));
  const row = host.querySelector('[data-cc-message="assistant"]') as HTMLElement;
  act(() => { row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
  const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => NEW_SESSION_ITEM.test(el.textContent ?? "")) as HTMLElement;
  act(() => { item.click(); });
  const composes = useInboxStore.getState().composes;
  act(() => root.unmount());
  host.remove();
  expect(composes).toHaveLength(1);
  expect(composes[0].initialQuery).toBe(`From [Deal assistant](https://codecast.sh/conversation/${CONV}#msg-m-reply):\n> ${REPLY}\n\n`);
});
