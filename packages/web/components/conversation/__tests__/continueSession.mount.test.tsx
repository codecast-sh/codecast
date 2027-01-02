// Continue on the composer's status line, through the real conversation view: it
// never stands beside words that say the agent is running. A stopped process's
// transcript keeps its last message for good, so its status decides the words.
// Run: bun test components/conversation/__tests__/continueSession.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const win = dom.window as any;
// The transcript is virtualized: without a box, no row is drawn.
class BoxObserver {
  constructor(private callback: ResizeObserverCallback) {}
  observe(el: Element) { queueMicrotask(() => { if (el.isConnected) this.callback([{ target: el, contentRect: { width: 700, height: 900 }, borderBoxSize: [{ blockSize: (el as HTMLElement).offsetHeight, inlineSize: 700 }] }] as any, this as any); }); }
  unobserve() {}
  disconnect() {}
}
const boxHeight = (el: HTMLElement) => (el.hasAttribute("data-sv-feed") ? 900 : 100);
Object.defineProperties(win.HTMLElement.prototype, {
  offsetHeight: { get() { return boxHeight(this); } },
  offsetWidth: { get() { return 700; } },
  clientHeight: { get() { return boxHeight(this); } },
  clientWidth: { get() { return 700; } },
  offsetParent: { get() { return win.document.body; } },
});
win.HTMLElement.prototype.getBoundingClientRect = function () { const height = boxHeight(this); return { x: 0, y: 0, top: 0, left: 0, right: 700, bottom: height, width: 700, height, toJSON() {} }; };
win.HTMLElement.prototype.scrollTo = () => {};
win.HTMLElement.prototype.scrollIntoView = () => {};
win.HTMLCanvasElement.prototype.getContext = () => null;
win.ResizeObserver = BoxObserver;
win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
const restoreGlobals = replaceGlobals({
  window: win, document: win.document, navigator: win.navigator, Event: win.Event, CustomEvent: win.CustomEvent,
  HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, DOMRect: win.DOMRect, MutationObserver: win.MutationObserver,
  ResizeObserver: BoxObserver, getComputedStyle: win.getComputedStyle.bind(win), localStorage: win.localStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const CONV = "k57abcdefghijklmnopqrstuvwxyz036";
const ME = "k57abcdefghijklmnopqrstuvwxyz037";
const { HEARTBEAT_ALIVE_MS } = await import("@codecast/shared/contracts");
const { MemoryRouter } = await import("react-router");
const { ConvexProviderWithAuth } = await import("convex/react");
const { useInboxStore, placeInboxRows } = await import("../../../store/inboxStore");
const { ConversationView } = await import("../../ConversationView");

const client = {
  clearAuth() {}, setAuth() {},
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
  connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {},
  mutation: async () => undefined, action: async () => undefined, query: async () => undefined,
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });

const host = win.document.createElement("div");
win.document.body.appendChild(host);
const root = createRoot(host);
afterAll(() => { act(() => root.unmount()); closeDomWindow(dom); restoreGlobals(); });

const THINKING = { role: "assistant", content: "", thinking: "Weighing the two layouts." };
const SAID = { role: "assistant", content: "Reading the two layouts." };
const ASKED = { role: "user", content: "Compare the two layouts." };
const HOURS_AGO = 2 * 3_600_000;

/** What the composer's status line draws for a session in this state. `placed: false` leaves the sidebar's last placement standing. */
async function statusLine(row: Record<string, unknown>, { tail = THINKING as Record<string, unknown>, age = HOURS_AGO, placed = true } = {}) {
  const at = Date.now() - age;
  const conversation = {
    _id: CONV, title: "Two layouts", user_id: ME, is_own: true, status: "active", agent_type: "claude_code", message_count: 1, started_at: Date.now() - HOURS_AGO,
    messages: [{ _id: "m-tail", message_uuid: "m-tail", timestamp: at, ...tail }],
  };
  await act(async () => {
    useInboxStore.setState({
      currentUser: { _id: ME },
      sessions: { [CONV]: { _id: CONV, session_id: "s-tail", user_id: ME, is_own: true, owned_by_me: true, status: "active", agent_type: "claude_code", title: conversation.title, project_path: "/src/project", message_count: 1, started_at: conversation.started_at, updated_at: at, is_idle: true, ...row } },
    } as any);
    if (placed) { const state = useInboxStore.getState(); placeInboxRows(state as any, { now: Date.now(), focusedId: state.currentSessionId ?? null }); }
    root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView conversation={conversation as any} commits={[]} pullRequests={[]} backHref="/" hideHeader showMessageInput isOwner /></MemoryRouter></ConvexProviderWithAuth>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
  return readLine();
}
function readLine() {
  const line = host.querySelector("[data-cc-composer-meta]");
  return {
    words: line.querySelector(":scope > p").textContent.trim(),
    live: line.hasAttribute("data-cc-status-live"),
    offers: [...line.querySelectorAll("button")].some((b: any) => b.textContent.trim() === "Continue"),
  };
}
const running = (agent_status: string) => { const now = Date.now(); return { agent_status, agent_status_updated_at: now, last_heartbeat: now, updated_at: now, is_idle: false }; };
const stalled = () => ({ settle_verdict: "needs_input", settle_verdict_at: Date.now(), settle_ask: { stalled: true, text: "The second layout is unread." } });

test("a stopped session offers Continue beside resting words, whatever its transcript ends on", async () => {
  for (const [tail, age] of [[THINKING, HOURS_AGO], [ASKED, HOURS_AGO], [SAID, HOURS_AGO], [SAID, 5_000]] as const) {
    const line = await statusLine({ agent_status: "stopped", agent_status_updated_at: Date.now() - 60_000 }, { tail, age });
    expect([tail.role, age, line.offers, line.live, line.words]).toEqual([tail.role, age, true, false, ""]);
  }
}, 60_000);

test("a stalled session with no running process offers Continue, whatever its transcript ends on", async () => {
  for (const agent_status of [null, "idle"]) for (const is_connected of [false, true]) for (const tail of [THINKING, ASKED, SAID]) {
    const line = await statusLine({ agent_status, is_connected, agent_status_updated_at: Date.now() - HOURS_AGO, ...stalled() }, { tail });
    expect([agent_status, is_connected, tail, line.offers, line.live]).toEqual([agent_status, is_connected, tail, true, false]);
  }
}, 60_000);

test("a stalled session that runs again says so over a thinking or unanswered tail", async () => {
  for (const tail of [THINKING, ASKED]) {
    await statusLine({ agent_status: "idle", agent_status_updated_at: Date.now() - HOURS_AGO, ...stalled() }, { tail });
    const line = await statusLine({ ...running("working"), ...stalled() }, { tail, placed: false });
    expect([line.words.startsWith("Working"), line.offers]).toEqual([true, false]);
  }
}, 60_000);

test("a message on its way to a stalled session shows as being delivered, without Continue", async () => {
  const row = { agent_status: "idle", agent_status_updated_at: Date.now() - HOURS_AGO, ...stalled() };
  useInboxStore.setState({ pendingMessages: { [CONV]: [{ _id: "p1", client_id: "p1", role: "user", content: "continue", timestamp: Date.now() }] } } as any);
  try { expect((await statusLine(row, { tail: ASKED })).offers).toBe(false); }
  finally { useInboxStore.setState({ pendingMessages: {} } as any); }
}, 60_000);

test("a running session whose heartbeat lapses never shows Continue beside Working, whichever clock reads it first", async () => {
  // Continue reads the row on the 30s clock, the status words on the 15s one. Hold both timers and tick only the first.
  const ticks: Array<() => void> = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms: number, ...rest: unknown[]) => {
    if (ms === 30_000) ticks.push(fn);
    return (realSetInterval as any)(fn, ms, ...rest);
  }) as any;
  const realNow = Date.now;
  try {
    await act(async () => { root.render(null); });
    const line = await statusLine(running("working"), { tail: SAID, age: 60_000 });
    expect([line.words.startsWith("Working"), line.offers]).toEqual([true, false]);
    Date.now = () => realNow() + HEARTBEAT_ALIVE_MS + 1_000;
    await act(async () => { placeInboxRows(useInboxStore.getState() as any, { now: Date.now() }); ticks.forEach((tick) => tick()); });
    const after = readLine();
    expect(after.words).toContain("Working");
    expect(after.offers).toBe(false);
  } finally {
    Date.now = realNow;
    globalThis.setInterval = realSetInterval;
  }
}, 60_000);

test("a stalled session that runs again drops Continue at once, before the sidebar places it again", async () => {
  expect((await statusLine({ agent_status: "idle", agent_status_updated_at: Date.now() - HOURS_AGO, ...stalled() }, { tail: SAID })).offers).toBe(true);
  for (const [status, words] of [["working", "Working"], ["thinking", "Thinking"], ["compacting", "Compacting"]]) {
    const line = await statusLine({ ...running(status!), ...stalled() }, { tail: SAID, placed: false });
    expect(line.words).toContain(words!);
    expect(line.offers).toBe(false);
  }
}, 60_000);
