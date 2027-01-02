// Continue above the composer, through the real conversation view: a last
// message that is only thinking stays last for good once the process stops, so
// the session's own status decides, never the transcript's tail.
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

test("a session that stopped while thinking offers Continue, and one still thinking does not", async () => {
  const at = Date.now() - 2 * 3_600_000;
  const conversation = {
    _id: CONV, title: "Stopped while thinking", user_id: ME, is_own: true, status: "active", agent_type: "claude_code", message_count: 1,
    messages: [{ _id: "m-thinking", message_uuid: "m-thinking", role: "assistant", timestamp: at, content: "", thinking: "Weighing the two layouts." }],
  };
  const show = async (row: Record<string, unknown>) => {
    await act(async () => {
      useInboxStore.setState({
        currentUser: { _id: ME },
        sessions: { [CONV]: { _id: CONV, session_id: "s-thinking", user_id: ME, is_own: true, owned_by_me: true, status: "active", agent_type: "claude_code", title: conversation.title, project_path: "/src/project", message_count: 1, started_at: at, updated_at: at, is_idle: true, ...row } },
      } as any);
      placeInboxRows(useInboxStore.getState() as any, { now: Date.now() });
      root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView conversation={conversation as any} commits={[]} pullRequests={[]} backHref="/" hideHeader showMessageInput isOwner /></MemoryRouter></ConvexProviderWithAuth>);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    return [...host.querySelectorAll("[data-cc-composer-meta] button")].some((b: any) => b.textContent.trim() === "Continue");
  };
  expect(await show({ agent_status: "stopped" })).toBe(true);
  const now = Date.now();
  expect(await show({ agent_status: "thinking", agent_status_updated_at: now, last_heartbeat: now, updated_at: now, is_idle: false })).toBe(false);
}, 60_000);
