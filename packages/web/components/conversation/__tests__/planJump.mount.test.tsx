// A jump to a message outside the cached tail draws a window of its own, and
// nothing keeps the store's rows current while it is open. A plan the stale
// tail still ends on must offer no answers there: the agent has written since,
// and the plan's key would answer whatever it asks now.
// Run: bun test components/conversation/__tests__/planJump.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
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

const CONV = "k57abcdefghijklmnopqrstuvwxyz034";
const ME = "k57abcdefghijklmnopqrstuvwxyz035";
const row = (id: string, timestamp: number, tool?: { id: string; name: string; input: string }) => ({ _id: id, message_uuid: id, role: "assistant", timestamp, content: tool ? "" : `words of ${id}`, tool_calls: tool ? [tool] : undefined });
const planRow = row("m-plan", 400, { id: "toolu_plan", name: "ExitPlanMode", input: JSON.stringify({ plan: "# Ship it\n\n1. Do it." }) });
const windowRows = [planRow, row("m-target", 500), row("m-after", 550)];

// The jump's two reads are answered; every other query stays loading.
const { getFunctionName } = await import("convex/server");
mock.module("../../../hooks/useQueryNoThrow", () => ({
  useQueryNoThrow: (fn: any, args: unknown) => {
    const name = args === "skip" ? "" : getFunctionName(fn);
    if (name === "messages:getMessageTimestamp") return { data: { timestamp: 500 } };
    if (name === "conversations:getMessagesAroundTimestamp") return { data: { messages: windowRows, has_more_above: true, has_more_below: false } };
    return { data: undefined };
  },
}));

const { MemoryRouter } = await import("react-router");
const { ConvexProviderWithAuth } = await import("convex/react");
const { useInboxStore } = await import("../../../store/inboxStore");
const { useConversationMessages } = await import("../../../hooks/useConversationMessages");
const { ConversationView } = await import("../../ConversationView");

const client = {
  clearAuth() {}, setAuth() {},
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
  connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {},
  mutation: async () => undefined, action: async () => undefined, query: async () => undefined,
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });

// The session page's own wiring: what the hook returns, handed to the view.
function Page({ messageId }: { messageId?: string }) {
  const { conversation, targetMode } = useConversationMessages(CONV, messageId);
  return conversation && <div data-target-mode={String(targetMode)}><ConversationView conversation={conversation as any} backHref="/" hideHeader showMessageInput={false} initialDensity="full" liveTail={!targetMode} /></div>;
}

const host = win.document.createElement("div");
win.document.body.appendChild(host);
const root = createRoot(host);
afterAll(() => { act(() => root.unmount()); closeDomWindow(dom); restoreGlobals(); });
const open = async (messageId?: string) => {
  await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><Page messageId={messageId} /></MemoryRouter></ConvexProviderWithAuth>); });
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
};
const planCard = () => !!host.querySelector("#msg-m-plan");
const answers = () => [...host.querySelectorAll("button")].map((b: any) => b.textContent.trim()).filter((t) => /^(Start|Request changes)/.test(t));

test("a plan the stale tail ends on loses its answers when a jump draws past it", async () => {
  // message_count 1 matches the held row, so nothing sets off a catch-up.
  useInboxStore.setState((s: any) => ({
    currentUser: { _id: ME },
    sessions: { ...s.sessions, [CONV]: { _id: CONV, user_id: ME, is_own: true, status: "active", message_count: 1, agent_type: "claude" } },
    messages: { ...s.messages, [CONV]: [planRow] },
  }) as any);

  // On the live tail the plan is the last thing the agent wrote, and can be answered.
  await open();
  expect(host.querySelector("[data-target-mode]")?.dataset.targetMode).toBe("false");
  expect(planCard()).toBe(true);
  expect(answers()).toHaveLength(3);

  // A link to a message the held tail lacks: the window shows the agent went on.
  await open("m-target");
  expect(host.querySelector("[data-target-mode]")?.dataset.targetMode).toBe("true");
  expect(host.textContent).toContain("words of m-after");
  expect(useInboxStore.getState().messages[CONV]).toHaveLength(1);
  expect(planCard()).toBe(true);
  expect(answers()).toHaveLength(0);
});
