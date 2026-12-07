// A message sent to a session parked on a block (here a usage limit) is not
// being delivered: nothing takes it until the block clears. Its bubble must
// not say "Queued — delivering your message to the agent". It says why it
// waits and puts the action that clears the block on the bubble itself, so
// the person is not left guessing for the 45 s idle grace (ct-106804: they
// read "delivering" for 39 s, pressed Continue in the blocked-sessions panel,
// saw no change and cancelled and retyped).
// Run: bun test components/conversation/__tests__/blockedPendingBubble.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";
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

const CONV = "blockedconv".padEnd(32, "0");

function seed() {
  const now = Date.now();
  useInboxStore.setState({
    sessions: {
      [CONV]: {
        _id: CONV, session_id: "s-b", agent_type: "claude_code", title: "Blocked", message_count: 4, updated_at: now,
        agent_status: "idle",
        pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 5 * 60_000,
      },
    },
    conversations: {},
    pending: {},
    pendingMessages: {},
    workQueuePlaces: null,
  } as any);
}

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <MemoryRouter><UserPrompt content="ok lets start with 1st" timestamp={Date.now()} messageId="pm-b" conversationId={CONV as any} isPending agentStatus="idle" /></MemoryRouter>,
  ));
  return {
    host,
    advance: (ms: number) => act(() => { jest.advanceTimersByTime(ms); }),
    unmount: () => { act(() => root.unmount()); host.remove(); },
  };
}

afterEach(() => jest.useRealTimers());

test("a pending message on a limit-blocked session names the block and offers its fix on the bubble, not 'delivering'", () => {
  jest.useFakeTimers();
  seed();
  const { host, advance, unmount } = mount();
  const check = () => {
    const text = host.textContent ?? "";
    // The miss: a calm "delivering" line for a message nothing is taking.
    expect(text).not.toContain("delivering your message");
    // Why it waits: the block, named on the bubble.
    expect(text).toMatch(/limit/i);
    // The action that clears it, on the bubble: a control other than Cancel.
    const actions = [...host.querySelectorAll("button, a")].map((el) => (el.textContent ?? "").trim()).filter((t) => t && !/^cancel$/i.test(t) && !/^(expand|collapse|fullscreen)$/i.test(t));
    expect(actions.length).toBeGreaterThan(0);
  };
  // Past the 20 s retry delay and inside the 45 s idle grace: the stretch the
  // recording spent on "Queued — delivering", and again on the minute.
  advance(25_000);
  check();
  advance(35_000);
  check();
  unmount();
});
