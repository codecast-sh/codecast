// A message sent to a session waiting in the work queue. The session has no
// agent yet, so its bubble must not say the message is delivering, that the
// agent has not confirmed it, or offer "Retry (kill & restart)": a restart
// starts the session past the queue. It says the session waits to start, with
// its place, from the moment it is sent and however long it waits. The same
// bubble on a session that is not queued still offers Retry past the grace.
// Run: bun test components/conversation/__tests__/queuedPendingBubble.mount.test.tsx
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

const CONV = "queuedconv".padEnd(32, "0");

function seed(queued: boolean, ownerId = "u-me") {
  useInboxStore.setState({
    currentUser: { _id: "u-me" },
    sessions: { [CONV]: { _id: CONV, session_id: "s-q", user_id: ownerId, agent_type: "claude_code", title: "Queued", message_count: 0, updated_at: Date.now(), ...(queued ? { start_queue_key: 7 } : {}) } },
    conversations: {},
    pending: {},
    pendingMessages: {},
    pendingMessageStatus: {},
    workQueuePlaces: queued ? { [CONV]: 1 } : null,
  } as any);
}

function mount(agentStatus?: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // Synchronous acts only: an awaited act hands its flush to setImmediate, which fake timers hold.
  act(() => root.render(
    <MemoryRouter><UserPrompt content="please review" timestamp={Date.now()} messageId="pm-1" conversationId={CONV as any} isPending agentStatus={agentStatus as any} /></MemoryRouter>,
  ));
  return {
    host,
    advance: (ms: number) => act(() => { jest.advanceTimersByTime(ms); }),
    unmount: () => { act(() => root.unmount()); host.remove(); },
  };
}

afterEach(() => jest.useRealTimers());

test("a queued session's pending message says it waits to start, at once and after a minute, and never offers Retry", () => {
  jest.useFakeTimers();
  seed(true);
  const { host, advance, unmount } = mount();
  const check = () => {
    const note = host.querySelector("[data-testid=pending-message-waiting-to-start]");
    expect(note?.textContent).toContain("Waiting to start · 1st");
    expect(note!.querySelector("a")!.getAttribute("href")).toBe("/resources#queue");
    expect(host.querySelector("[data-testid=pending-message-retry]")).toBeNull();
    expect(host.textContent).not.toContain("Retry");
    expect(host.textContent).not.toContain("No confirmation from the agent");
    expect(host.textContent).not.toMatch(/queued|sending/i);
  };
  check();
  advance(60_000);
  check();
  unmount();
});

test("the same message on a session that is not queued still offers Retry past the grace", () => {
  jest.useFakeTimers();
  seed(false);
  const { host, advance, unmount } = mount();
  expect(host.querySelector("[data-testid=pending-message-waiting-to-start]")).toBeNull();
  advance(60_000);
  expect(host.querySelector("[data-testid=pending-message-retry]")?.textContent).toContain("Retry (kill & restart)");
  unmount();
});

// 2026-12-27: "I never want to see queued again". A message on its way
// says Sending, or nothing at all while the agent is mid-turn.
test("a message on its way says Sending, or nothing mid-turn, and never Queued", () => {
  jest.useFakeTimers();
  const line = (host: HTMLElement) => host.querySelector("[data-testid=pending-message-sending]")?.textContent;
  for (const status of ["working", "thinking", "idle", "waiting", "dormant", "done", "connected"]) {
    const midTurn = status === "working" || status === "thinking";
    seed(false);
    const { host, advance, unmount } = mount(status);
    // An idle agent is given a few quiet seconds before the line shows.
    for (let i = 0; i < 30 && !line(host); i++) advance(1_000);
    expect([status, line(host)]).toEqual([status, midTurn ? undefined : "SendingCancel"]);
    expect(host.textContent).not.toMatch(/queued/i);
    unmount();
  }
});

// cl-269: a new member's sessions sat on "Waiting to start" all evening, and
// the only way out he found was moving each one to the machine it was already
// on. The line itself starts it now, and stops saying it waits at once.
test("the waiting line starts the session now, on the spot", () => {
  seed(true);
  const calls: Array<[string, unknown[]]> = [];
  const owner = {};
  useInboxStore.getState()._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return { device: "937415a4" }; }, { owner });
  const { host, unmount } = mount();
  const press = host.querySelector<HTMLButtonElement>("[data-testid=pending-message-start-now]");
  expect(press?.textContent).toBe("Start now");
  act(() => press!.click());
  expect(calls.map(([a, args]) => [a, args[0]])).toEqual([["startQueuedNow", CONV]]);
  expect(host.querySelector("[data-testid=pending-message-waiting-to-start]")).toBeNull();
  unmount();
  useInboxStore.getState()._clearDispatch(owner);
});

// Only the owner may start a queued session (workQueue.startNow refuses
// anyone else), so a teammate reading it sees the wait without the press.
test("a teammate reading someone else's waiting session gets no Start now", () => {
  seed(true, "u-teammate");
  const { host, unmount } = mount();
  expect(host.querySelector("[data-testid=pending-message-waiting-to-start]")).not.toBeNull();
  expect(host.querySelector("[data-testid=pending-message-start-now]")).toBeNull();
  unmount();
});
