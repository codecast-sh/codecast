// ct-103996: a session waiting on two cards pinned "You: answer the two cards…",
// the person pressed the `You` row, nothing happened, and they typed five
// free-form replies into the composer instead. The row is the way to the
// cards: pressing any part of it (the `You` label included) opens the
// decision, and the panel knows the session has open questions from the
// store, not only from a docked card that happens to have registered itself.
// Run: bun test components/__tests__/threadStateAskOpensDecision.mount.test.tsx
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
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
const { useInboxStore, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { ThreadStatePanel, ThreadStatePanelView } = await import("../ThreadStatePanel");

const NOW = Date.now();
const ID = "bills".padEnd(32, "0");
// The pin from the recording (rp-31109), shortened.
const STATE = [
  "Waiting on you: answer the two cards",
  "You: say whether house.gov and senate.gov links count, and whether law numbers and U.S. Code citations stay",
  "Done: your bill links parsed",
].join("\n");
const PIN = { thread_state: STATE, thread_state_status: "blocked", thread_state_at: NOW - 60_000, thread_state_msg_count: 8 };

beforeEach(() => {
  document.body.innerHTML = "";
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: {
      [ID]: {
        _id: ID, session_id: "s-bills", agent_type: "claude_code", title: "Tool milestones buildout", user_id: "me", owned_by_me: true, status: "active",
        started_at: NOW - 3_600_000, updated_at: NOW - 60_000, last_heartbeat: NOW - 1_000, message_count: 8,
        is_idle: true, agent_status: "blocked", project_path: "/src/project", ...PIN,
      },
    },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {
      d1: { _id: "d1", conversation_id: ID, session_id: "s-bills", question: "How many bills does a link show?", options: [{ label: "One" }, { label: "All" }], blocking: true, status: "pending", created_at: NOW - 40_000 },
      d2: { _id: "d2", conversation_id: ID, session_id: "s-bills", question: "Which Congress does a number belong to?", options: [{ label: "Current" }, { label: "Cited" }], blocking: true, status: "pending", created_at: NOW - 30_000 },
    },
    currentUser: { _id: "me", name: "Jason" },
    currentSessionId: null,
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
});

async function mount(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const labelOf = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll("span")].find((s) => s.textContent?.trim() === label) ?? null;

test("pressing the `You` label itself opens the decision", async () => {
  let opened = 0;
  const { host, unmount } = await mount(
    <ThreadStatePanelView conversationId={ID} threadState={STATE} threadStateAt={NOW - 60_000} threadStateMsgCount={8} threadStateStatus="blocked"
      messageCount={8} now={NOW} collapsed={false} prStatus={null} onToggle={() => {}} onOpenDecision={() => { opened++; }} />,
  );
  const you = labelOf(host, "You");
  expect(you).not.toBeNull();
  await act(async () => { you!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  expect(opened).toBe(1);
  await unmount();
});

test("with two open questions in the store and no card docked, the `You` row still offers a way to the cards", async () => {
  // No SessionDecisionCard is mounted, so nothing registered an opener: the
  // panel must learn of the open questions from the store.
  const { host, unmount } = await mount(<ThreadStatePanel conversationId={ID} threadState={STATE} threadStateAt={PIN.thread_state_at} threadStateMsgCount={8} threadStateStatus="blocked" messageCount={8} />);
  expect(host.textContent).toContain("house.gov");
  expect(host.querySelector("[data-state-open-decision]")).not.toBeNull();
  await unmount();
});
