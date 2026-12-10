// ct-108490: a session pinned `blocked` on a pull request ("PR #25326 is out
// of the queue; re-add it") stayed filed under Needs you after that pull
// request merged, with the merged chip drawn right beside the ask, and the
// panel's only way to settle it was an X invisible until hover.
//
// What a fixed build does: once the pull request the ask names has merged,
// the sidebar stops filing the session under Needs you and the panel stops
// calling it a live ask; and the pinned state's clear control is visible
// without hovering.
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
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;
const { useInboxStore, placeInboxRows, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { ThreadStatePanel } = await import("../ThreadStatePanel");

const NOW = Date.now();
const ID = "shepherd".padEnd(32, "0");
const PR_ID = "pr25326".padEnd(32, "0");
// The reported pin (rp-38063), as the agent wrote it.
const PIN = {
  thread_state: "PR #25326 is out of the queue; the test that blocked it is now fixed on main\nYou: re-add PR #25326 to the merge queue",
  thread_state_status: "blocked",
  thread_state_at: NOW - 6 * 3_600_000,
  thread_state_msg_count: 40,
};

function seed(prState: "open" | "merged") {
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: {
      [ID]: {
        _id: ID, session_id: "s-shepherd", agent_type: "claude_code", title: "Shepherd #25326", user_id: "me", owned_by_me: true, status: "active",
        started_at: NOW - 12 * 3_600_000, updated_at: NOW - 6 * 3_600_000, last_heartbeat: NOW - 1_000, message_count: 40,
        is_idle: true, agent_status: "idle", project_path: "/src/project", ...PIN,
      },
    },
    pullRequests: {
      [PR_ID]: { _id: PR_ID, repository: "codecast-sh/codecast", number: 25326, state: prState, title: "Fix the flaky queue test" },
    },
    pullRequestSessions: {
      l1: { _id: "l1", pull_request_id: PR_ID, conversation_id: ID, tier: "committed" },
    },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    currentUser: { _id: "me", name: "Jason" },
    currentSessionId: null,
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
}

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter>
    <ThreadStatePanel conversationId={ID} threadState={PIN.thread_state} threadStateAt={PIN.thread_state_at} threadStateMsgCount={PIN.thread_state_msg_count} threadStateStatus={PIN.thread_state_status} messageCount={40} />
  </MemoryRouter>));
  await act(async () => { placeInboxRows(useInboxStore.getState() as any, { now: NOW }); await Promise.resolve(); });
  return { host, done: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const needsYou = () => placeInboxRows(useInboxStore.getState() as any, { now: NOW }).needsInput.map((r: any) => r._id);

beforeEach(() => { document.body.innerHTML = ""; });

test("guard: while the PR it names is still open, the blocked ask files under Needs you", async () => {
  seed("open");
  expect(needsYou()).toEqual([ID]);
  const { host, done } = await mount();
  expect(host.textContent).toContain("Needs you");
  await done();
});

test("once the PR the ask names has merged, the session leaves Needs you and the panel stops calling it a live ask", async () => {
  seed("merged");
  expect(needsYou()).not.toContain(ID);
  const { host, done } = await mount();
  expect(host.textContent).toContain("merged");
  expect(host.textContent).not.toContain("Needs you");
  await done();
});

test("the pinned state's clear control is visible without hovering", async () => {
  seed("merged");
  const { host, done } = await mount();
  const clear = host.querySelector('button[aria-label="Clear the pinned state"]');
  expect(clear).not.toBeNull();
  expect(clear!.className.split(/\s+/)).not.toContain("opacity-0");
  await done();
});
