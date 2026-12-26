// The Closed group, mounted over a seeded store: a closed session keeps its
// armed triggers, and they show under its card the way triggers show under
// every card in the sidebar (CardBars). A killed session had them canceled,
// so nothing shows under it.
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
  FocusEvent: dom.window.FocusEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  DocumentFragment: dom.window.DocumentFragment,
  NodeFilter: dom.window.NodeFilter,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} }),
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;
const { useInboxStore, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, "0");
const CLOSED = id("closed");
const KILLED = id("killed");

const row = (_id: string, title: string) => ({
  _id, title, session_id: `s-${_id.slice(0, 6)}`, user_id: "me", owned_by_me: true, status: "active",
  started_at: NOW - 3_600_000, updated_at: NOW - 60_000, last_heartbeat: NOW - 1_000, message_count: 12,
  is_idle: true, agent_status: "idle", project_path: "/src/project",
  inbox_dismissed_at: NOW - 30_000,
});
const task = (_id: string, conv: string, status: string) => ({
  _id, title: `Check CI for ${conv.slice(0, 6)}`, prompt: "check CI", status, schedule_type: "recurring", mode: "apply",
  run_at: NOW + 3_600_000, created_at: NOW - 3_600_000, originating_conversation_id: conv,
});

function seed() {
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    // A close stamps inbox_closed_at equal to its dismissed stamp; a kill stamps the retirement marker and completes it.
    sessions: { [CLOSED]: { ...row(CLOSED, "Closed with a trigger"), inbox_closed_at: NOW - 30_000 }, [KILLED]: { ...row(KILLED, "Killed, trigger canceled"), inbox_killed_at: NOW - 30_000, status: "completed" } },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    // A kill cancels the trigger (completed, stamped); a close keeps it armed.
    agentTasks: { t1: task("t1", CLOSED, "scheduled"), t2: { ...task("t2", KILLED, "completed"), canceled_on_kill_at: NOW - 30_000 } },
    currentUser: { _id: "me", name: "Ashot" },
    clientState: { ui: { inbox_scope: "mine", show_old: true, card_bars: "full" } },
  } as any);
}

async function mountInbox() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

// The block a hidden bucket draws per card: the card and the bars under it.
const blockOf = (host: HTMLElement, sessionId: string) => host.querySelector(`[data-session-id="${sessionId}"]`)?.closest(".border-b") as HTMLElement | null;

beforeEach(() => { document.body.innerHTML = ""; seed(); });

test("in the Closed group a closed card shows its armed trigger under it, and a killed card shows none", async () => {
  const m = await mountInbox();
  const head = [...m.host.querySelectorAll("[data-sv-hidden-label]")].find((el) => el.textContent?.startsWith("Closed"));
  expect(head?.textContent).toBe("Closed (2)");
  await act(async () => { (head!.closest("button") as HTMLButtonElement).click(); });

  const closed = blockOf(m.host, CLOSED)!;
  const killed = blockOf(m.host, KILLED)!;
  expect(closed).not.toBeNull();
  expect(killed).not.toBeNull();
  expect(closed).not.toBe(killed);
  expect(closed.querySelector('[data-schedrow="t1"]')).not.toBeNull();
  expect(killed.querySelector("[data-schedrow]")).toBeNull();
  await m.unmount();
});

test("a closed card's X is a Kill that asks first (it would cancel the trigger); a killed card's X takes it off the list", async () => {
  const calls: unknown[][] = [];
  const realConvCommand = useInboxStore.getState().convCommand;
  useInboxStore.setState({ convCommand: (async (...args: unknown[]) => { calls.push(args); }) as any });
  try {
    const m = await mountInbox();
    const head = [...m.host.querySelectorAll("[data-sv-hidden-label]")].find((el) => el.textContent?.startsWith("Closed"));
    await act(async () => { (head!.closest("button") as HTMLButtonElement).click(); });
    const xOf = (id: string, label: string) => blockOf(m.host, id)!.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

    expect(xOf(CLOSED, "Remove from list")).toBeNull();
    await act(async () => { xOf(CLOSED, "Kill")!.click(); });
    const review = document.querySelector("[data-switch-review]");
    expect(review?.textContent).toContain("Check CI for");
    expect(calls).toEqual([]);
    await act(async () => { (document.querySelector("[data-switch-cancel]") as HTMLButtonElement).click(); });

    expect(xOf(KILLED, "Kill")).toBeNull();
    await act(async () => { xOf(KILLED, "Remove from list")!.click(); });
    expect(calls.map((c) => [c[0], c[1], (c[2] as any)?.mark_completed])).toEqual([[KILLED, "killSession", true]]);
    await m.unmount();
  } finally {
    useInboxStore.setState({ convCommand: realConvCommand } as any);
  }
});

// The Stashed header counts the cards it draws, as the live sections do: a
// stashed lead's subagents fold under its card and add nothing until subagents
// are shown. Before this, a bucket drawing 4 cards read "Stashed (46)".
test("the Stashed count leaves out the subagents folded under a card", async () => {
  const LEAD = id("lead");
  const stashed = (_id: string, title: string, extra: Record<string, unknown> = {}) => {
    const { inbox_dismissed_at: _dismissed, ...rest } = row(_id, title);
    return { ...rest, inbox_stashed_at: NOW - 30_000, ...extra };
  };
  const sessions = {
    [LEAD]: stashed(LEAD, "Stashed lead"),
    [id("sub1")]: stashed(id("sub1"), "Worker one", { is_subagent: true, parent_conversation_id: LEAD }),
    [id("sub2")]: stashed(id("sub2"), "Worker two", { is_subagent: true, parent_conversation_id: LEAD }),
  };
  const stashHead = (host: HTMLElement) => [...host.querySelectorAll("[data-sv-hidden-label]")].find((el) => el.textContent?.startsWith("Stashed"))?.textContent;

  useInboxStore.setState({ sessions, agentTasks: {} } as any);
  let m = await mountInbox();
  expect(stashHead(m.host)).toBe("Stashed (1)");
  await m.unmount();

  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({ sessions, agentTasks: {}, clientState: { ui: { inbox_scope: "mine", show_old: true, card_bars: "full", show_subagents: true } } } as any);
  m = await mountInbox();
  expect(stashHead(m.host)).toBe("Stashed (3)");
  await m.unmount();
});
