import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { replaceGlobals } from "../../../test-helpers/globals";
import type { ChatMessageView } from "../../chat/chatTypes";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const offsets = new WeakMap<Element, number>();
let viewport = 400;
let rowHeight = 50;
const height = (el: Element) => el.classList.contains("ch-list") ? viewport : el.getAttribute("data-vkey")?.includes("tall") ? 900 : rowHeight;
class TestResizeObserver {
  observe() {}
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
  offsetHeight: { get() { return height(this); } },
  offsetWidth: { get() { return 700; } },
  clientHeight: { get() { return height(this); } },
  clientWidth: { get() { return 700; } },
  scrollHeight: { get() { return this.classList.contains("ch-list") ? Math.max(viewport, Number.parseFloat(this.querySelector(".ch-list-sizer")?.style.height ?? "0")) : height(this); } },
  offsetParent: { get() { return dom.window.document.body; } },
});
dom.window.HTMLElement.prototype.getBoundingClientRect = function () { return { x: 0, y: 0, top: 0, left: 0, right: 700, bottom: height(this), width: 700, height: height(this), toJSON() {} }; };
dom.window.HTMLElement.prototype.scrollTo = function (x: any, y?: number) { this.scrollTop = typeof x === "object" ? x.top ?? this.scrollTop : y ?? 0; };
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
(dom.window as any).ResizeObserver = TestResizeObserver;
(dom.window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
const restore = replaceGlobals({ window: dom.window, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, DOMRect: dom.window.DOMRect, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), ResizeObserver: TestResizeObserver, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });
const { ChatMessageList } = await import("../../chat/ChatMessageList");
const now = Date.now();
const message = (i: number, overrides: Partial<ChatMessageView> = {}): ChatMessageView => ({ id: `message-${i}`, author: { id: "other", name: "Teammate" }, content: `Message ${i}`, createdAt: now + i, ...overrides });
const pause = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const nextFrame = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });

for (const inThread of [false, true]) test(`incoming messages immediately pin ${inThread ? "a thread" : "a channel"}, even while scrolled away`, async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let messages = Array.from({ length: 40 }, (_, i) => message(i));
  const render = () => act(async () => root.render(<ChatMessageList messages={messages} viewerId="me" channelId={`arrival-${inThread}`} now={now} inThread={inThread}/>));
  try {
    await render();
    await pause(1050);
    const feed = host.querySelector<HTMLElement>(".ch-list")!;
    await act(async () => { feed.scrollTop = 600; feed.dispatchEvent(new Event("scroll")); });
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeGreaterThan(500);
    messages = [...messages, message(40)];
    await render();
    await nextFrame();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeLessThanOrEqual(1);
    messages = [...messages, message(41, { id: "tall", content: "A tall incoming message.\n\n".repeat(80) })];
    await render();
    await pause(700);
    await nextFrame();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeLessThanOrEqual(1);
  } finally { await act(async () => root.unmount()); host.remove(); }
}, 15000);

test("edits and older pages preserve history, while equal-timestamp arrivals pin", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let messages = Array.from({ length: 40 }, (_, i) => message(i));
  let channelId = "history-fixture";
  let targetMessageId: string | undefined;
  const render = () => act(async () => root.render(<ChatMessageList messages={messages} viewerId="me" channelId={channelId} targetMessageId={targetMessageId} now={now}/>));
  try {
    await render();
    await pause(1050);
    const feed = host.querySelector<HTMLElement>(".ch-list")!;
    await act(async () => { feed.scrollTop = 600; feed.dispatchEvent(new Event("scroll")); });
    messages = messages.map(m => m.id === "message-39" ? { ...m, content: "Edited" } : m);
    await render();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeGreaterThan(500);
    messages = [message(-1), ...messages];
    await render();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeGreaterThan(500);
    messages = [...messages, message(40, { createdAt: now + 39 })];
    await render();
    await nextFrame();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeLessThanOrEqual(1);
    channelId = "linked-room";
    targetMessageId = "message-10";
    messages = Array.from({ length: 40 }, (_, i) => message(i));
    await render();
    await pause(700);
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeGreaterThan(500);
    messages = [...messages, message(41)];
    await render();
    await nextFrame();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeLessThanOrEqual(1);
    await pause(700);
    await act(async () => { feed.scrollTop = 500; feed.dispatchEvent(new Event("scroll")); });
    messages = [...messages, message(42, { author: { id: "me", name: "Me" }, pending: true })];
    await render();
    await nextFrame();
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeLessThanOrEqual(1);
    await act(async () => { feed.scrollTop = 500; feed.dispatchEvent(new Event("scroll")); });
    await pause(700);
    expect(feed.scrollHeight - feed.scrollTop - feed.clientHeight).toBeGreaterThan(500);
  } finally { await act(async () => root.unmount()); host.remove(); }
}, 15000);

test("the newest message is reported only once it has been on screen", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let messages = Array.from({ length: 40 }, (_, i) => message(i));
  let channelId = "thread:tail";
  let targetMessageId: string | undefined;
  let canReportRead = false;
  const reports: string[] = [];
  const render = () => act(async () => root.render(<ChatMessageList messages={messages} viewerId="me" channelId={channelId} targetMessageId={targetMessageId} canReportRead={canReportRead} onReachedBottom={(shown) => reports.push(shown[shown.length - 1].id)} now={now} inThread/>));
  const feed = () => host.querySelector<HTMLElement>(".ch-list")!;
  const scrollTo = (top: number) => act(async () => { feed().scrollTop = top; feed().dispatchEvent(new Event("scroll")); });
  try {
    // Open in a tab nobody is looking at, then looked at.
    await render();
    await pause(700);
    expect(reports).toEqual([]);
    canReportRead = true;
    await render();
    await pause(400);
    expect(reports).toEqual(["message-39"]);
    // An answer that finishes in place is reported again.
    messages = [...messages, message(40, { agentStatus: "thinking" })];
    await render();
    await pause(700);
    await pause(400);
    messages = messages.map((m) => m.id === "message-40" ? { ...m, agentStatus: "done" as const } : m);
    await render();
    await pause(400);
    expect(reports).toEqual(["message-39", "message-40", "message-40"]);
    // A link to an old reply opens away from the newest one.
    reports.length = 0;
    await act(async () => root.render(null));
    channelId = "thread:linked";
    targetMessageId = "message-10";
    messages = Array.from({ length: 40 }, (_, i) => message(i));
    await render();
    await pause(700);
    expect(feed().scrollHeight - feed().scrollTop - feed().clientHeight).toBeGreaterThan(500);
    expect(reports).toEqual([]);
    await scrollTo(feed().scrollHeight);
    await pause(400);
    expect(reports).toEqual(["message-39"]);
  } finally { await act(async () => root.unmount()); host.remove(); }
}, 15000);

test("a thread with no replies is reported after another with none", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const reports: string[] = [];
  const open = (id: string) => act(async () => root.render(<ChatMessageList messages={[]} header={<p>root</p>} viewerId="me" channelId={id} onReachedBottom={() => reports.push(id)} now={now} inThread/>));
  try {
    for (const id of ["thread:a", "thread:b"]) { await open(id); await pause(700); await pause(400); }
    expect(reports).toEqual(["thread:a", "thread:b"]);
  } finally { await act(async () => root.unmount()); host.remove(); }
}, 15000);

// A link to an old message. Channel and thread share the list, so both hold it.
for (const inThread of [false, true]) {
  const all = Array.from({ length: 40 }, (_, i) => message(i));
  const linked = async (name: string, o: { cached: ChatMessageView[]; page: ChatMessageView[]; target: string }, check: (ctx: {
    feed: () => HTMLElement; fromBottom: () => number; reports: string[]; render: (messages: ChatMessageView[], loading: boolean) => Promise<void>;
  }) => Promise<void>) => {
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    const reports: string[] = [];
    const feed = () => host.querySelector<HTMLElement>(".ch-list")!;
    const render = (messages: ChatMessageView[], loading: boolean) => act(async () => root.render(<ChatMessageList messages={messages} loading={loading} viewerId="me" channelId={`${name}-${inThread}`} targetMessageId={o.target} onReachedBottom={(shown) => reports.push(shown[shown.length - 1].id)} now={now} inThread={inThread}/>));
    try {
      await render(o.cached, true);
      await pause(600);
      await pause(400);
      expect(reports).toEqual([]);
      // The rows land a render before the feed says so.
      await render(o.page, true);
      await render(o.page, false);
      // Placed at the end of the first wait, read during the second.
      await pause(700);
      await pause(400);
      await check({ feed, reports, render, fromBottom: () => feed().scrollHeight - feed().scrollTop - feed().clientHeight });
    } finally { await act(async () => root.unmount()); host.remove(); viewport = 400; rowHeight = 50; }
  };
  const where = inThread ? "a thread" : "a channel";

  for (const [name, cached] of [["alone", [all[10]]], ["with the newest three", [all[10], ...all.slice(37)]], ["with everything", all]] as const) {
    test(`a link into ${where} whose target is cached ${name} stays on it, unread below`, () =>
      linked(`cached ${name}`, { cached: [...cached], page: all, target: "message-10" }, async ({ feed, fromBottom, reports, render }) => {
        expect(fromBottom()).toBeGreaterThan(500);
        // Centered: rows are 50px and the view 400.
        expect(Math.abs(feed().scrollTop - (12 + 10 * 50 - 175))).toBeLessThan(120);
        expect(reports).toEqual([]);
        await act(async () => { feed().scrollTop = feed().scrollHeight; });
        await pause(400);
        expect(reports).toEqual(["message-39"]);
        await render([...all, message(40)], false);
        await pause(400);
        expect(fromBottom()).toBeLessThanOrEqual(1);
        expect(reports).toEqual(["message-39", "message-40"]);
      }), 15000);
  }

  test(`a link into ${where} whose rows are taller than guessed reads nothing at the top`, () => {
    viewport = 700; rowHeight = 106;
    const page = Array.from({ length: 14 }, (_, i) => message(i, { content: "x".repeat(88) }));
    return linked("tall rows", { cached: page, page, target: "message-0" }, async ({ feed, fromBottom, reports }) => {
      expect(fromBottom()).toBeGreaterThan(500);
      expect(reports).toEqual([]);
      await act(async () => { feed().scrollTop = feed().scrollHeight; });
      await pause(400);
      expect(reports).toEqual(["message-13"]);
    });
  }, 15000);

  test(`a link into ${where}, then at the newest for only a moment, reads nothing`, () =>
    linked("short jump", { cached: all, page: all, target: "message-3" }, async ({ feed, fromBottom, reports }) => {
      // What a dragged scrollbar does: the rows there then measure taller.
      await act(async () => { feed().scrollTop = feed().scrollHeight; });
      expect(fromBottom()).toBeLessThan(100);
      feed().scrollTop -= 400;
      await pause(400);
      expect(fromBottom()).toBeGreaterThan(100);
      expect(reports).toEqual([]);
    }), 15000);

  test(`a link into ${where} that fits on screen is read once it settles`, () => {
    viewport = 900;
    const page = all.slice(0, 12);
    return linked("fits", { cached: [page[0]], page, target: "message-0" }, async ({ reports }) => {
      expect(reports).toEqual(["message-11"]);
    });
  }, 15000);
}
