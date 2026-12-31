import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProviderWithAuth } from "convex/react";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../../test-helpers/globals";
import type { ConversationData } from "../../conversation/types";

// A read pressed in a transcript the window is not showing (a task page's
// thread, a peek) belongs to that transcript, and the long transcript draws
// only the rows near the reader: scrolling the pressed row out of range must
// not end the read. This mounts the real conversation view and its real
// virtualized list.
// Run: bun test --isolate components/readAloud/__tests__/readAloud.transcript.mount.test.tsx

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const offsets = new WeakMap<Element, number>();
const rowHeight = (el: Element) => ((el as HTMLElement).style.height === "0px" ? 0 : el.hasAttribute("data-sv-feed") ? 500 : 50);
class TestResizeObserver {
  constructor(public callback: ResizeObserverCallback) {}
  observe(el: Element) {
    queueMicrotask(() => {
      if (el.isConnected) this.callback([{ target: el, borderBoxSize: [{ blockSize: rowHeight(el), inlineSize: 700 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    });
  }
  unobserve() {}
  disconnect() {}
}
Object.defineProperties(dom.window.HTMLElement.prototype, {
  scrollTop: {
    get() { return offsets.get(this) ?? 0; },
    set(value: number) {
      const next = Math.max(0, Math.min(value, Math.max(0, this.scrollHeight - this.clientHeight)));
      if (next === (offsets.get(this) ?? 0)) return;
      offsets.set(this, next);
      queueMicrotask(() => { if (this.isConnected) this.dispatchEvent(new dom.window.Event("scroll")); });
    },
  },
  offsetHeight: { get() { return rowHeight(this); } },
  offsetWidth: { get() { return 700; } },
  clientHeight: { get() { return rowHeight(this); } },
  clientWidth: { get() { return 700; } },
  scrollHeight: { get() { return this.hasAttribute("data-sv-feed") ? Number.parseFloat(this.querySelector("[data-vkey]")?.parentElement.style.height ?? "500") : rowHeight(this); } },
  offsetParent: { get() { return dom.window.document.body; } },
});
dom.window.HTMLElement.prototype.getBoundingClientRect = function () { return { x: 0, y: 0, top: 0, left: 0, right: 700, bottom: rowHeight(this), width: 700, height: rowHeight(this), toJSON() {} }; };
dom.window.HTMLElement.prototype.scrollTo = function (x: any, y?: number) { this.scrollTop = typeof x === "object" ? x.top ?? this.scrollTop : y ?? 0; };
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLCanvasElement.prototype.getContext = (() => null) as any;
(dom.window as any).ResizeObserver = TestResizeObserver;
(dom.window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });

const spoken: string[] = [];
let cancels = 0;
(dom.window as any).SpeechSynthesisUtterance = class {
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  constructor(public text: string) {}
};
(dom.window as any).speechSynthesis = { getVoices: () => [{ name: "Local", localService: true, lang: "en-US", default: true, voiceURI: "Local" }], addEventListener() {}, removeEventListener() {}, speak: (u: any) => void spoken.push(u.text), cancel: () => void cancels++ };

const restore = replaceGlobals({ window: dom.window, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, DOMRect: dom.window.DOMRect, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), ResizeObserver: TestResizeObserver, SpeechSynthesisUtterance: (dom.window as any).SpeechSynthesisUtterance, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });

const { ConversationView } = await import("../../ConversationView");
const { ReadAloudRuntime } = await import("../ReadAloudRuntime");
const { useInboxStore } = await import("../../../store/inboxStore");
const { readAloudState, _resetReadAloudForTests } = await import("../../../lib/readAloud/player");
const { transcriptShows } = await import("../../../lib/readAloud/transcripts");

const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });
const client = { clearAuth() {}, setAuth() {}, action: async () => ({ ok: false, reason: "unconfigured", error: "Read aloud is not configured" }), watchQuery() { return { onUpdate() { return () => {}; }, localQueryResult() { return undefined; }, journal() { return undefined; } }; }, connectionState() { return { isWebSocketConnected: true }; }, subscribeToConnectionState() { return () => {}; }, mutation() { throw Error("Unexpected mutation"); }, query() { return Promise.resolve(undefined); } } as any;
const empty: never[] = [];
const conversation: ConversationData = { _id: "jx7transcript".padEnd(32, "0") as any, title: "Transcript", messages: Array.from({ length: 800 }, (_, i) => ({ _id: `kx7row${String(i).padStart(4, "0")}`.padEnd(32, "0"), role: "assistant", timestamp: 1_000_000 + i * 1000, content: `Message ${i} says something worth reading.` })), message_count: 800, agent_type: "codex", status: "completed" };

const settle = (ms = 100) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

test("scrolling the pressed row out of the drawn range does not end the read, and closing the transcript does", async () => {
  Object.defineProperty(dom.window.document, "visibilityState", { value: "visible", configurable: true });
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Tester", read_aloud: "on" },
    // The window shows a project page: the transcript below is a surface of it, not an open conversation.
    tabs: [{ id: "t1", title: "Project", path: "/projects/pr-1", createdAt: 1 }],
    activeTabId: "t1",
  } as any);
  const host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  const root = createRoot(host);
  const view = (on: boolean, shown: ConversationData = conversation) => (
    <ConvexProviderWithAuth client={client} useAuth={useAuth}>
      <MemoryRouter>
        <ReadAloudRuntime />
        {on ? <ConversationView conversation={shown} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} /> : null}
      </MemoryRouter>
    </ConvexProviderWithAuth>
  );
  try {
    await act(async () => root.render(view(true)));
    await settle(300);
    const feed = host.querySelector<HTMLElement>("[data-sv-feed]")!;
    const pressedRow = () => host.querySelector<HTMLElement>("[data-cc-message]")!;
    const button = pressedRow().querySelector<HTMLButtonElement>("button[aria-label='Read aloud']");
    expect(button).not.toBeNull();
    const messageId = pressedRow().id.replace(/^msg-/, "");
    await act(async () => button!.click());
    await settle(200);
    expect(readAloudState()).toMatchObject({ messageId, phase: "playing" });

    // The reader scrolls to the top of the transcript: the pressed row is no longer drawn.
    await act(async () => {
      feed.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -8000, bubbles: true }));
      feed.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(host.querySelector(`#msg-${messageId}`)).toBeNull();
    await settle(1500);
    expect(readAloudState()).toMatchObject({ messageId, phase: "playing" });

    // The transcript says which conversation it draws, and the inbox draws the next session in the same element: the voice stops.
    const main = host.querySelector("main[data-cc-conversation]")!;
    expect(transcriptShows(main)).toBe(String(conversation._id));
    expect(main.hasAttribute("data-cc-conversation-id")).toBe(false);
    const next: ConversationData = { ...conversation, _id: "jx7nexttranscript".padEnd(32, "0") as any, messages: conversation.messages.slice(0, 20), message_count: 20 };
    await act(async () => root.render(view(true, next)));
    expect(host.querySelector("main[data-cc-conversation]")).toBe(main);
    expect(transcriptShows(main)).toBe(String(next._id));
    await settle(300);
    expect(readAloudState().phase).toBe("idle");
  } finally {
    _resetReadAloudForTests();
    await act(() => root.unmount());
    host.remove();
  }
}, 40_000);
