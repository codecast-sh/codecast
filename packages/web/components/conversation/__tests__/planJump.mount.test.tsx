// A jump to a message outside the cached tail draws a window of its own, and
// nothing keeps the store's rows current while it is open. A plan the stale
// tail still ends on must offer no answers there: the agent has written since,
// and the plan's key would answer whatever it asks now. A plan that is still
// waiting can be answered again from the live tail, so the view offers the way
// back even when the window already reaches the last message.
// Run: bun test components/conversation/__tests__/planJump.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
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
const target = row("m-target", 300);
const after = row("m-after", 550);
// What the server holds: the plan is still waiting, or the agent has gone on.
let serverRows = [target, planRow, after];

// The jump's two reads are answered; every other query stays loading.
const { getFunctionName } = await import("convex/server");
mock.module("../../../hooks/useQueryNoThrow", () => ({
  useQueryNoThrow: (fn: any, args: unknown) => {
    const name = args === "skip" ? "" : getFunctionName(fn);
    if (name === "messages:getMessageTimestamp") return { data: { timestamp: 300 } };
    if (name === "conversations:getMessagesAroundTimestamp") return { data: { messages: serverRows, has_more_above: true, has_more_below: false } };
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
  mutation: async () => undefined, action: async () => undefined, 
  // The catch-up a return to the live tail starts, and the page a cold tail loads.
  query: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    if (name === "conversations:getNewMessages") return { messages: serverRows.filter((m) => m.timestamp > args.after_timestamp), has_more: false };
    if (name === "conversations:listMessages") return { page: [...serverRows].reverse(), isDone: true, continueCursor: null };
    return undefined;
  },
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });

// The session page's own wiring: what the hook returns, handed to the view.
function Page({ messageId }: { messageId?: string }) {
  const { conversation, targetMode, hasMoreBelow, jumpToEnd } = useConversationMessages(CONV, messageId);
  return conversation && <div data-target-mode={String(targetMode)}><ConversationView conversation={conversation as any} backHref="/" hideHeader showMessageInput={false} initialDensity="full" liveTail={!targetMode} hasMoreBelow={hasMoreBelow} onJumpToEnd={jumpToEnd} /></div>;
}

const host = win.document.createElement("div");
win.document.body.appendChild(host);
const root = createRoot(host);
afterAll(() => { act(() => root.unmount()); closeDomWindow(dom); restoreGlobals(); });
const open = async (messageId?: string) => {
  await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><Page messageId={messageId} /></MemoryRouter></ConvexProviderWithAuth>); });
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
};
const targetMode = () => host.querySelector("[data-target-mode]")?.dataset.targetMode;
const planCard = () => !!host.querySelector("#msg-m-plan");
const answers = () => [...host.querySelectorAll("button")].map((b: any) => b.textContent.trim()).filter((t) => /^(Start|Request changes)/.test(t));
const bottomButton = () => host.querySelector('button[aria-label="Scroll to bottom"]');
const shown = (b: any) => !!b && b.getAttribute("aria-hidden") !== "true";
const hold = (tail: unknown[], messageCount: number) => useInboxStore.setState((s: any) => ({
  currentUser: { _id: ME },
  sessions: { ...s.sessions, [CONV]: { _id: CONV, user_id: ME, is_own: true, status: "active", message_count: messageCount, agent_type: "claude" } },
  messages: { ...s.messages, [CONV]: tail },
}) as any);
const toBottom = async () => {
  await act(async () => { bottomButton().dispatchEvent(new win.MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
};
beforeEach(async () => { await act(async () => { root.render(null); }); });

test("a plan the stale tail ends on loses its answers when a jump draws past it, and the way back does not restore them", async () => {
  serverRows = [target, planRow, after];
  // message_count 1 matches the held row, so nothing sets off a catch-up.
  hold([planRow], 1);

  // On the live tail the plan is the last thing the agent wrote, and can be answered.
  await open();
  expect(targetMode()).toBe("false");
  expect(planCard()).toBe(true);
  expect(answers()).toHaveLength(3);
  expect(shown(bottomButton())).toBe(false);

  // A link to a message the held tail lacks: the window shows the agent went on.
  await open("m-target");
  expect(targetMode()).toBe("true");
  expect(host.textContent).toContain("words of m-after");
  expect(useInboxStore.getState().messages[CONV]).toHaveLength(1);
  expect(planCard()).toBe(true);
  expect(answers()).toHaveLength(0);

  // Back on the live tail the store catches up with the agent, and the plan stays passed.
  await act(async () => { hold([planRow], 2); });
  expect(shown(bottomButton())).toBe(true);
  await toBottom();
  expect(targetMode()).toBe("false");
  expect(host.textContent).toContain("words of m-after");
  expect(answers()).toHaveLength(0);
});

for (const [held, tail] of [["the held tail ends on it", [planRow]], ["nothing is held", []]] as const) {
  test(`a plan still waiting at the end of a jump's window gets its answers back from the bottom button when ${held}`, async () => {
    serverRows = [target, planRow];
    hold([...tail], 2);
    await open("m-target");
    expect(targetMode()).toBe("true");
    expect(planCard()).toBe(true);
    expect(answers()).toHaveLength(0);

    // Nothing is below this window, and the button is there all the same.
    expect(shown(bottomButton())).toBe(true);
    await toBottom();
    expect(targetMode()).toBe("false");
    expect(planCard()).toBe(true);
    expect(answers()).toHaveLength(3);
    // The jump has ended: no cancel button, and nothing left to go back to.
    expect(shown(bottomButton())).toBe(false);
  });
}
