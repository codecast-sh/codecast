// Turns the agent passed on draw as one gray line in the thread, which opens
// to the messages it stands for and closes again.
// Run: bun test components/conversation/__tests__/passLine.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { formatScheduledTask, formatSessionMessage } from "@codecast/shared/contracts";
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

const wake = (id: string, timestamp: number, body: string) => ({ _id: id, message_uuid: id, role: "user", timestamp, content: formatSessionMessage("unknown", body, { name: "Trip bookings", intent: "inform" }) });
const say = (id: string, timestamp: number, content: string) => ({ _id: id, message_uuid: id, role: "assistant", timestamp, content });
const rows = [
  { _id: "p1", message_uuid: "p1", role: "user", timestamp: 100, content: "How is the trip going?" },
  say("a1", 200, "Everything is booked."),
  wake("w1", 300, "The calendar entry is fixed."), say("x1", 310, "[pass]"),
  wake("w2", 400, "The hotel was emailed."), say("x2", 410, "[pass]"),
  wake("w4", 450, "Which seat?"), { ...say("x3", 460, "[pass]"), tool_calls: [{ id: "q1", name: "AskUserQuestion", input: JSON.stringify({ questions: [{ question: "Aisle or window?", header: "Seat", multiSelect: false, options: [{ label: "Aisle", description: "Near the door" }, { label: "Window", description: "With a view" }] }] }) }] },
  wake("w3", 500, "The hotel said no."), say("a2", 510, "The hotel refused, so we need another room."),
];

const { MemoryRouter } = await import("react-router");
const { ConvexProviderWithAuth } = await import("convex/react");
const { useInboxStore } = await import("../../../store/inboxStore");
const { ConversationView } = await import("../../ConversationView");

const client = {
  clearAuth() {}, setAuth() {},
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
  connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {},
  mutation: async () => undefined, action: async () => undefined, query: async () => undefined,
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });
const conversation = { _id: CONV, user_id: ME, is_own: true, status: "active", message_count: rows.length, agent_type: "claude", messages: rows };

const host = win.document.createElement("div");
win.document.body.appendChild(host);
const root = createRoot(host);
afterAll(() => { act(() => root.unmount()); closeDomWindow(dom); restoreGlobals(); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 200)); });
const lines = () => [...host.querySelectorAll("[data-pass-line]")] as any[];

for (const density of ["full", "condensed", "compact"] as const) {
  test(`${density}: passed turns are one line that opens and closes, and everything said stays`, async () => {
    await act(async () => {
      useInboxStore.setState((s: any) => ({ currentUser: { _id: ME }, sessions: { ...s.sessions, [CONV]: { ...conversation, messages: undefined } } }) as any);
      root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView key={density} conversation={conversation as any} backHref="/" hideHeader showMessageInput={false} initialDensity={density} /></MemoryRouter></ConvexProviderWithAuth>);
    });
    await settle();
    expect(lines()).toHaveLength(1);
    expect(lines()[0].textContent).toContain("Trip bookings");
    expect(lines()[0].textContent).toContain("×2");
    expect(host.textContent).not.toContain("[pass]");
    expect(host.textContent).not.toContain("The calendar entry is fixed.");
    if (density !== "compact") expect(host.textContent).toContain("Aisle or window?");
    expect(host.textContent).toContain("Everything is booked.");
    expect(host.textContent).toContain("The hotel refused");

    await act(async () => { lines()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true })); });
    await settle();
    expect(lines()[0].getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("The calendar entry is fixed.");
    expect(host.textContent).toContain("The hotel was emailed.");
    expect(host.textContent).not.toContain("[pass]");

    await act(async () => { lines()[0].dispatchEvent(new win.MouseEvent("click", { bubbles: true })); });
    await settle();
    expect(host.textContent).not.toContain("The hotel was emailed.");
  });
}

for (const density of ["full", "condensed", "compact"] as const) {
  test(`${density}: work inside a passed trigger never hides the answer before it, and a jump shows it`, async () => {
    const work = [
      { _id: "p1", message_uuid: "p1", role: "user", timestamp: 100, content: "How is the trip going?" },
      say("a1", 200, "Everything is booked."),
      { _id: "t1", message_uuid: "t1", role: "user", timestamp: 300, content: formatScheduledTask({ title: "Check the flight", body: "Look at the flight." }) },
      say("b1", 310, "Checking the flight now."),
      { ...say("b2", 320, ""), tool_calls: [{ id: "b2t", name: "Read", input: JSON.stringify({ file_path: "/trip/flight.md" }) }] },
      say("b3", 330, "[pass]"),
    ];
    const id = `${CONV.slice(0, -1)}${density[1]}`;
    const thread = { ...conversation, _id: id, message_count: work.length, messages: work };
    const view: { current: any } = { current: null };
    await act(async () => {
      useInboxStore.setState((s: any) => ({ currentUser: { _id: ME }, sessions: { ...s.sessions, [id]: { ...thread, messages: undefined } } }) as any);
      root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView key={`work-${density}`} ref={view} conversation={thread as any} backHref="/" hideHeader showMessageInput={false} initialDensity={density} /></MemoryRouter></ConvexProviderWithAuth>);
    });
    await settle();
    expect(host.textContent).toContain("Everything is booked.");
    expect(lines()).toHaveLength(1);
    expect(host.textContent).not.toContain("Checking the flight now.");
    expect(host.textContent).not.toContain("flight.md");

    await act(async () => { view.current.scrollToMessage("b2"); });
    await settle();
    expect(lines()[0].getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("Checking the flight now.");
    expect(host.textContent).toContain("flight.md");
    expect(host.textContent).toContain("Everything is booked.");
  });
}
