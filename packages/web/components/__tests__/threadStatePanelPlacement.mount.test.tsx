// The panel above the composer follows the sidebar when it places again. The
// sidebar places while it renders, after the store has published, so a
// section move with no store write reaches the panel only through its
// subscription to the placement (placedInboxVersion).
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  DocumentFragment: dom.window.DocumentFragment,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;
const { useInboxStore, placeInboxRows, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { INBOX_CLOCK_MS, subscribeCoarseTick } = await import("../../hooks/useCoarseNow");
const { useHeaderPlacement } = await import("../../hooks/useDrawnInSplit");
const { useFleetSummaries } = await import("../presence/useMemberActivity");
const { ThreadStatePanel } = await import("../ThreadStatePanel");

const NOW = Date.now();
const ID = "asker".padEnd(32, "0");
const PIN = { thread_state: "Asked which flow to ship through", thread_state_status: "dormant", thread_state_at: NOW - 60_000, thread_state_msg_count: 8 };

beforeEach(() => {
  document.body.innerHTML = "";
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: {
      [ID]: {
        _id: ID, session_id: "s-asker", agent_type: "claude_code", title: "Asker", user_id: "me", owned_by_me: true, status: "active",
        started_at: NOW - 3_600_000, updated_at: NOW - 60_000, last_heartbeat: NOW - 1_000, message_count: 8,
        is_idle: true, agent_status: "dormant", project_path: "/src/project", ...PIN,
      },
    },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {
      d1: { _id: "d1", conversation_id: ID, session_id: "s-asker", question: "Which flow?", options: [{ label: "Ship" }, { label: "Wait" }], blocking: true, status: "pending", created_at: NOW - 30_000 },
    },
    currentUser: { _id: "me", name: "Jason" },
    currentSessionId: null,
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
});

test("a section move the sidebar makes, with no store write, reaches the panel's chip", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ThreadStatePanel conversationId={ID} threadState={PIN.thread_state} threadStateAt={PIN.thread_state_at} threadStateMsgCount={PIN.thread_state_msg_count} threadStateStatus={PIN.thread_state_status} messageCount={8} />,
  ));
  // No placement yet: the row's own verdict agrees with its dormant pin.
  expect(host.textContent).toContain("Sleeping");

  // The sidebar places: the open decision files the session under Questions. Nothing writes the store.
  await act(async () => {
    expect(placeInboxRows(useInboxStore.getState() as any, { now: NOW }).questions.map((r) => r._id)).toEqual([ID]);
    await Promise.resolve();
  });
  expect(host.textContent).toContain("Needs you");
  expect(host.textContent).not.toContain("Sleeping");
  await act(async () => root.unmount());
  host.remove();
});

test("useHeaderPlacement beside ThreadStatePanel never flickers Needs you back to In progress past the idle grace", async () => {
  // Hold both the 15s and 30s coarse clocks at a past tick (inside the 45s
  // grace) while Date.now() has already crossed AGENT_IDLE_GRACE_MS.
  const tickAt = Date.now();
  const stopClock15 = subscribeCoarseTick(INBOX_CLOCK_MS, () => {});
  const stopClock30 = subscribeCoarseTick(30_000, () => {});
  const nowAfterGrace = tickAt + 10_000;
  const idleAt = nowAfterGrace - 46_000; // 46s ago at Date.now(), 36s ago at tickAt
  const nowSpy = spyOn(Date, "now").mockReturnValue(nowAfterGrace);
  const blockedPin = {
    thread_state: "Owl is off, so its shutdown log can't be read yet\nYou: plug the Pi in",
    thread_state_status: "blocked",
    thread_state_at: idleAt - 6_000,
    thread_state_msg_count: 8,
  };
  useInboxStore.setState({
    sessions: {
      [ID]: {
        _id: ID, session_id: "s-owl", agent_type: "claude_code", title: "Owl", user_id: "me", owned_by_me: true, status: "active",
        is_pinned: true, inbox_pinned_at: idleAt - 120_000,
        started_at: idleAt - 3_600_000, updated_at: idleAt, agent_status_updated_at: idleAt,
        last_heartbeat: nowAfterGrace - 5_000, daemon_alive_until: nowAfterGrace + 60_000, message_count: 8,
        is_idle: false, agent_status: "idle", project_path: "/src/family", ...blockedPin,
      },
    },
    sessionDecisions: {},
  } as any);

  let headerState: string | null = null;
  let fleetWorking: number | null = null;
  let fleetNeedsYou: number | null = null;
  function HeaderProbe() {
    headerState = useHeaderPlacement(ID).workState;
    const summary = useFleetSummaries().get("me");
    fleetWorking = summary?.working ?? 0;
    fleetNeedsYou = summary?.needsYou ?? 0;
    return null;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      placeInboxRows(useInboxStore.getState() as any, { focusedId: null, now: nowAfterGrace });
      root.render(
        <>
          <HeaderProbe />
          <ThreadStatePanel conversationId={ID} threadState={blockedPin.thread_state} threadStateAt={blockedPin.thread_state_at} threadStateMsgCount={blockedPin.thread_state_msg_count} threadStateStatus={blockedPin.thread_state_status} messageCount={8} />
        </>,
      );
      await Promise.resolve();
    });
    expect(headerState as string | null).toBe("needs_input");
    expect(fleetWorking as number | null).toBe(0);
    expect(fleetNeedsYou as number | null).toBe(1);
    expect(host.textContent).toContain("Needs you");
    expect(host.textContent).not.toContain("In progress");
    await act(async () => root.unmount());
  } finally {
    nowSpy.mockRestore();
    stopClock15();
    stopClock30();
    host.remove();
  }
});

test("a session the classifier files under Needs you, with no pin, shows the ask and context above the composer", async () => {
  const row = useInboxStore.getState().sessions[ID];
  useInboxStore.setState({
    sessions: {
      [ID]: {
        ...row, agent_status: "idle", thread_state: null, thread_state_status: null, thread_state_at: null, thread_state_msg_count: null,
        idle_summary: "Both layouts passed the mobile check.", settle_verdict: "needs_input", settle_ask: { need: "decision", text: "Pick where the status goes." },
      },
    },
  } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    placeInboxRows(useInboxStore.getState() as any, { now: NOW });
    root.render(<ThreadStatePanel conversationId={ID} messageCount={8} />);
  });
  expect(host.textContent).toContain("Pick where the status goes.");
  await act(async () => host.querySelector("button")!.click());
  const card = document.querySelector("[data-cc-state-card]");
  expect(card?.textContent).toContain("Both layouts passed the mobile check.");
  expect(card?.textContent).toContain("Decision");
  expect(card?.querySelector('[aria-label="Clear the pinned state"]')).toBeNull();
  await act(async () => {
    useInboxStore.setState({ sessions: { [ID]: { ...useInboxStore.getState().sessions[ID], settle_ask: null } } } as any);
  });
  expect(host.innerHTML).toBe("");
  await act(async () => root.unmount());
  host.remove();
});

test("folding shrinks the line to its pin in every thread, and the pin still opens the card", async () => {
  const row = useInboxStore.getState().sessions[ID];
  useInboxStore.setState({ sessions: { [ID]: { ...row, agent_status: "idle", settle_ask: null, settle_verdict: null } } } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const pin = { threadState: "Two ways to go\nYou: pick one", threadStateAt: Date.now(), threadStateMsgCount: 8, threadStateStatus: "blocked", messageCount: 8 };
  const folded = () => !!host.querySelector("[data-cc-state-line][data-cc-state-folded]");
  const fold = () => host.querySelector<HTMLButtonElement>("[data-cc-state-fold]")!;
  await act(async () => root.render(<ThreadStatePanel conversationId={ID} {...pin} />));
  expect(folded()).toBe(false);
  await act(async () => fold().click());
  expect(folded()).toBe(true);
  expect(useInboxStore.getState().clientState.ui?.thread_state_collapsed).toBe(true);
  await act(async () => host.querySelector("button")!.click());
  expect(document.querySelector("[data-cc-state-card]")?.textContent).toContain("pick one");
  // Another thread opens folded too; with no composer the line has a row of its own and stays whole.
  await act(async () => root.render(<ThreadStatePanel conversationId="another-thread" {...pin} />));
  expect(folded()).toBe(true);
  await act(async () => root.render(<ThreadStatePanel conversationId="another-thread" {...pin} strip />));
  expect(folded()).toBe(false);
  expect(fold()).toBeNull();
  await act(async () => root.render(<ThreadStatePanel conversationId={ID} {...pin} />));
  await act(async () => fold().click());
  expect(folded()).toBe(false);
  await act(async () => root.unmount());
  host.remove();
});

test("Continue sends once from a stopped session and defers to questions and pending sends", async () => {
  const { ContinueSession } = await import("../ContinueSession");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const row = { ...useInboxStore.getState().sessions[ID], agent_status: "stopped", thread_state: null, thread_state_status: null };
  const sent: string[] = [];
  const send = (text: string) => {
    sent.push(text);
    useInboxStore.getState().addOptimisticMessage(ID, text);
  };
  try {
    for (const patch of [{ awaiting_input: true }, { pending_api_error: true }, { has_pending: true },
      { settle_ask: { need: "decision", text: "Which date?" } }, { settle_ask: { text: "Which date?" } }, { agent_status: "working" }, { settle_ask: { stalled: true, text: "Tell it to run the build" } }]) {
      await act(async () => {
        useInboxStore.setState({ sessions: { [ID]: { ...row, ...patch } }, sessionDecisions: {} } as any);
        placeInboxRows(useInboxStore.getState() as any, { now: NOW });
        root.render(<ContinueSession id={ID} send={send} />);
      });
      if (!(patch as any).settle_ask?.stalled) expect(host.textContent).toBe("");
    }
    // Its process went to sleep or left no status: the verdict alone says it only needs telling to go on.
    for (const agent_status of ["idle", "hibernated", null]) {
      for (const settle_ask of [undefined, { stalled: true, text: "Tell it to run the build" }]) {
        await act(async () => {
          useInboxStore.setState({ sessions: { [ID]: { ...row, agent_status, settle_ask, settle_verdict: settle_ask ? "needs_input" : undefined } } } as any);
          placeInboxRows(useInboxStore.getState() as any, { now: NOW });
        });
        expect([agent_status, host.textContent]).toEqual([agent_status, settle_ask ? "Continue" : ""]);
      }
    }
    const button = host.querySelector("button")!;
    expect(button?.textContent).toBe("Continue");
    await act(async () => { button.click(); button.click(); });
    expect(sent).toEqual(["continue"]);
    expect(host.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
