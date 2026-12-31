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

function mount(agentStatus?: string, sentAt = Date.now()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // Synchronous acts only: an awaited act hands its flush to setImmediate, which fake timers hold.
  act(() => root.render(
    <MemoryRouter><UserPrompt content="please review" timestamp={sentAt} messageId="pm-1" conversationId={CONV as any} isPending agentStatus={agentStatus as any} /></MemoryRouter>,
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

// 2026-12-28, Ashot: "please get rid of this message".
test("a message on its way to a live or idle agent draws no status line", () => {
  jest.useFakeTimers();
  for (const status of [undefined, "idle", "connected", "waiting", "dormant", "done"]) {
    seed(false);
    const { host, advance, unmount } = mount(status);
    let offersCancel = false;
    // Up to the grace nothing is drawn; past it the stuck line carries Cancel.
    for (let i = 0; i < 600 && !offersCancel; i++) {
      expect([status, host.textContent]).toEqual([status, expect.not.stringMatching(/queued|delivering|cancel/i)]);
      advance(1_000);
      offersCancel = !!host.querySelector("[data-testid=pending-message-retry]");
    }
    expect([status, offersCancel]).toEqual([status, true]);
    expect(host.textContent).toContain("Cancel");
    unmount();
  }
});

test("a session that is starting still says so", () => {
  jest.useFakeTimers();
  seed(false);
  const { host, advance, unmount } = mount("starting");
  for (let i = 0; i < 30 && !host.querySelector("[data-testid=pending-message-starting]"); i++) advance(1_000);
  expect(host.querySelector("[data-testid=pending-message-starting]")?.textContent).toContain("Starting up");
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

// Stop and send holds its message until the turn has stopped. Before that no
// machine has it, so Retry (kill & restart) would restart a session that is not late.
test("a message held for its stop never offers Retry, and its grace starts when it is released", () => {
  for (const status of [undefined, "idle", "dormant"]) {
    jest.useFakeTimers();
    seed(false);
    const row = { message_id: "srv-1", client_id: "pm-1", created_at: Date.now(), content: "please review", queued: true };
    const put = (state: string, release = {}) => act(() => useInboxStore.setState({ pendingMessageStatus: { [CONV]: { ...row, ...release, status: state, inflight: [{ ...row, ...release, status: state }] } } } as any));
    put("held");
    const { host, advance, unmount } = mount(status);
    const retry = () => host.querySelector("[data-testid=pending-message-retry]");
    for (let i = 0; i < 30; i++) {
      advance(10_000);
      expect([status, retry()]).toEqual([status, null]);
    }
    put("pending", { deliverable_at: Date.now() });
    expect([status, retry()]).toEqual([status, null]);
    advance(30_000);
    expect([status, retry()]).toEqual([status, null]);
    advance(60_000);
    expect([status, !!retry()]).toEqual([status, true]);
    unmount();
    jest.useRealTimers();
  }
});

// The conversation is opened after the release, so this window never saw the hold.
test("a message released before the conversation was opened is not late for the time it was held", () => {
  for (const status of [undefined, "idle", "dormant"]) {
    jest.useFakeTimers();
    seed(false);
    const sentAt = Date.now() - 5 * 60_000;
    const row = { message_id: "srv-1", client_id: "pm-1", created_at: sentAt, deliverable_at: Date.now(), content: "please review", queued: true, status: "pending" };
    act(() => useInboxStore.setState({ pendingMessageStatus: { [CONV]: { ...row, inflight: [row] } } } as any));
    const { host, advance, unmount } = mount(status, sentAt);
    const retry = () => host.querySelector("[data-testid=pending-message-retry]");
    expect([status, retry()]).toEqual([status, null]);
    advance(15_000);
    expect([status, retry()]).toEqual([status, null]);
    advance(75_000);
    expect([status, !!retry()]).toEqual([status, true]);
    unmount();
    jest.useRealTimers();
  }
});
