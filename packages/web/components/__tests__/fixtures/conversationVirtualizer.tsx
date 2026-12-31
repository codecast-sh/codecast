import { afterAll, expect, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProviderWithAuth } from "convex/react";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../../test-helpers/globals";
import type { ConversationData } from "../../conversation/types";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const sizes = new WeakMap<Element, number>();
let onHeightRead: ((el: HTMLElement) => void) | undefined;
const offsets = new WeakMap<Element, number>();
const observers = new Set<TestResizeObserver>();
// A background tab pane is display:none: nothing in it has a box.
let paneHidden = false;
let scrollerReads = 0;
// A row's height by its key, for a test whose rows unmount and mount again.
const keyedSizes = new Map<string, number>();
const height = (el: Element) => paneHidden || (el as HTMLElement).style.height === "0px" ? 0 : sizes.get(el) ?? keyedSizes.get((el as HTMLElement).dataset?.vkey ?? "") ?? (el.hasAttribute("data-sv-feed") ? 500 : 50);
/** Every observer reports each of its targets again, as a browser does when a pane hides or shows. */
const reportAllBoxes = () => {
  for (const observer of [...observers]) {
    const entries = [...observer.targets].filter((el) => el.isConnected).map((el) => ({ target: el, contentRect: { width: paneHidden ? 0 : 700, height: height(el) }, borderBoxSize: [{ blockSize: height(el), inlineSize: paneHidden ? 0 : 700 }] }));
    if (entries.length) observer.callback(entries as unknown as ResizeObserverEntry[], observer as unknown as ResizeObserver);
  }
};
class TestResizeObserver {
  targets = new Set<Element>();
  constructor(public callback: ResizeObserverCallback) { observers.add(this); }
  observe(el: Element) {
    this.targets.add(el);
    queueMicrotask(() => {
      if (this.targets.has(el) && el.isConnected) this.callback([{ target: el, borderBoxSize: [{ blockSize: height(el), inlineSize: 700 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    });
  }
  unobserve(el: Element) { this.targets.delete(el); }
  disconnect() { this.targets.clear(); observers.delete(this); }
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
  offsetHeight: { get() { onHeightRead?.(this); return height(this); } },
  offsetWidth: { get() { return 700; } },
  clientHeight: { get() { if (this.hasAttribute("data-sv-feed")) scrollerReads++; return height(this); } },
  clientWidth: { get() { return 700; } },
  scrollHeight: { get() { if (this.hasAttribute("data-sv-feed")) scrollerReads++; return this.hasAttribute("data-sv-feed") ? Number.parseFloat(this.querySelector("[data-vkey]")?.parentElement.style.height ?? "500") : height(this); } },
  offsetParent: { get() { return dom.window.document.body; } },
});
dom.window.HTMLElement.prototype.getBoundingClientRect = function () { const width = paneHidden ? 0 : 700; return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height(this), width, height: height(this), toJSON() {} }; };
dom.window.HTMLElement.prototype.scrollTo = function (x: any, y?: number) { this.scrollTop = typeof x === "object" ? x.top ?? this.scrollTop : y ?? 0; };
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLCanvasElement.prototype.getContext = (() => null) as any;
(dom.window as any).ResizeObserver = TestResizeObserver;
(dom.window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
const restore = replaceGlobals({ window: dom.window, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, DOMRect: dom.window.DOMRect, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), ResizeObserver: TestResizeObserver, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { repairTimer.mockRestore(); dom.window.close(); restore(); });
const { ConversationView } = await import("../../ConversationView");
const { useInboxStore } = await import("../../../store/inboxStore");
const { ShortcutProvider, isMac } = await import("../../../shortcuts");
const { getPaletteSessionCommands } = await import("../../../lib/paletteSessionCommands");
const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });
const client = { clearAuth() {}, setAuth() {}, watchQuery() { return { onUpdate() { return () => {}; }, localQueryResult() { return undefined; }, journal() { return undefined; } }; }, connectionState() { return { isWebSocketConnected: true }; }, subscribeToConnectionState() { return () => {}; }, mutation() { throw Error("Unexpected mutation"); }, query() { return Promise.resolve(undefined); } } as any;
const empty: never[] = [];
// What the transcript is still doing: a commit, or a scroll event reaching any scroller.
let commits = 0;
let activity = 0;
const onRender = () => { commits++; activity++; };
dom.window.document.addEventListener("scroll", () => { activity++; }, true);
const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
/**
 * Waits until the transcript is at rest: a whole wait with no commit and no
 * scroll. A scroll goes on for up to 250ms after its last event (the
 * virtualizer's "scrolling" flag, the reader's input window) and ends in
 * commits, so a check made at a fixed time after one passes or fails with the
 * speed of the host. Timers run in the order they fall due, so each of those
 * has run by the time this wait ends, however far a busy host falls behind.
 */
const settle = async () => {
  for (let pass = 0, seen = -1; seen !== activity; pass++) {
    if (pass === 40) throw new Error("The transcript never came to rest");
    seen = activity;
    await wait(300);
  }
};
/**
 * Past the scroll event a conversation sends itself 1000ms after it opens
 * (ConversationView's initial scroll), which re-renders it and holds off the
 * size repair. Its timer is set in the opening commit, before this one.
 */
const opened = async () => { await wait(1100); await settle(); };
/** The once-a-second size repair, held so it runs when a test says. */
const repairTicks: (() => void)[] = [];
const interval = globalThis.setInterval;
const repairTimer = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, delay: number, ...args: unknown[]) => {
  if (delay === 1000) repairTicks.push(callback);
  return interval(callback, delay === 1000 ? 2_000_000_000 : delay, ...args);
}) as typeof setInterval);
const conversation: ConversationData = { _id: "perf-fixture" as any, title: "Resize fixture", messages: Array.from({ length: 80 }, (_, i) => ({ _id: `perf-row-${i}`, role: "assistant", timestamp: 1_000_000 + i * 1000, content: `Message ${i}` })), message_count: 800, agent_type: "codex", status: "completed" };

for (const messageCount of [80, 800]) test(`a measured row resize keeps geometry and progress current for ${messageCount} messages`, async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const errors = spyOn(console, "error");
  try {
    await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><Profiler id="transcript" onRender={onRender}><ConversationView conversation={{ ...conversation, _id: `fixture-${messageCount}` as any, messages: conversation.messages.map(m => ({ ...m, _id: `${messageCount}-${m._id}` })), message_count: messageCount }} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} /></Profiler></MemoryRouter></ConvexProviderWithAuth>); });
    await opened();
    expect(errors.mock.calls.filter((args) => args.some((arg) => String(arg).includes("flushSync was called")))).toEqual([]);
    const feed = host.querySelector<HTMLElement>("[data-sv-feed]")!;
    await act(async () => {
      feed.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -800, bubbles: true }));
      feed.scrollTop -= 800;
    });
    await settle();
    const rows = [...host.querySelectorAll<HTMLElement>("[data-vkey]")];
    expect(rows.length).toBeGreaterThan(2);
    const row = rows.at(-2)!;
    const container = row.parentElement!;
    const resize = async () => act(async () => {
      sizes.set(row, height(row) + 8);
      for (const observer of observers) if (observer.targets.has(row)) observer.callback([{ target: row, borderBoxSize: [{ blockSize: height(row), inlineSize: 700 }] } as unknown as ResizeObserverEntry], observer as unknown as ResizeObserver);
    });
    await resize();
    await settle();
    const beforeHeight = Number.parseFloat(container.style.height);
    const beforeCommits = commits;
    await resize();
    expect(Number.parseFloat(container.style.height)).toBe(beforeHeight + 8);
    const progress = host.querySelector<HTMLElement>("[data-cc-scroll-progress]");
    expect(progress).not.toBeNull();
    if (messageCount > 150) {
      expect(commits).toBe(beforeCommits);
    } else {
      expect(Number.parseFloat(progress!.style.height)).toBeCloseTo(feed.scrollTop / (feed.scrollHeight - feed.clientHeight) * 100, 2);
    }
  } finally { await act(() => root.unmount()); host.remove(); errors.mockRestore(); }
}, 30_000);

test("a pane that hides and comes back keeps every row's height and place, and reads no layout for a reader mid-transcript", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><Profiler id="transcript" onRender={onRender}><ConversationView conversation={{ ...conversation, _id: "hidden-pane-fixture" as any, messages: conversation.messages.map(m => ({ ...m, _id: `hidden-${m._id}` })), message_count: 800 }} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} /></Profiler></MemoryRouter></ConvexProviderWithAuth>); });
    await opened();
    const feed = host.querySelector<HTMLElement>("[data-sv-feed]")!;
    // The reader wheels up into the middle of the transcript: a load is armed
    // and stays armed, far from the top.
    await act(async () => {
      feed.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -800, bubbles: true }));
      feed.scrollTop -= 800;
    });
    await settle();
    const rows = [...host.querySelectorAll<HTMLElement>("[data-vkey]")];
    expect(rows.length).toBeGreaterThan(2);
    const container = rows[0].parentElement!;
    // Rows of different heights, so a lost measurement shows.
    await act(async () => {
      rows.forEach((row, i) => keyedSizes.set(row.dataset.vkey!, 60 + (i % 5) * 20));
      reportAllBoxes();
    });
    await settle();
    const placed = () => [...host.querySelectorAll<HTMLElement>("[data-vkey]")].map((row) => `${row.dataset.vkey}@${row.style.top}`).join(" ");
    const heightBefore = container.style.height;
    const placedBefore = placed();
    const offsetBefore = feed.scrollTop;
    expect(Number.parseFloat(heightBefore)).toBeGreaterThan(500);
    expect(feed.scrollTop).toBeGreaterThan(1200);

    // The tab goes to the background.
    const commitsBefore = commits;
    scrollerReads = 0;
    await act(async () => {
      paneHidden = true;
      reportAllBoxes();
    });
    await settle();
    // A pane with no viewport draws no rows; what it must keep is their heights.
    expect(container.style.height).toBe(heightBefore);

    // And comes back.
    await act(async () => {
      paneHidden = false;
      reportAllBoxes();
    });
    await settle();
    expect(container.style.height).toBe(heightBefore);
    expect(placed()).toBe(placedBefore);
    expect(feed.scrollTop).toBe(offsetBefore);
    // No row lost its height, so no row was measured again: nothing to commit
    // per row, and the armed load never read the page.
    expect(commits - commitsBefore).toBeLessThanOrEqual(4);
    expect(scrollerReads).toBeLessThanOrEqual(6);
  } finally { paneHidden = false; keyedSizes.clear(); await act(() => root.unmount()); host.remove(); }
}, 30_000);

test("size repair reads all row heights before changing geometry", async () => {
  repairTicks.length = 0;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><Profiler id="transcript" onRender={onRender}><ConversationView conversation={{ ...conversation, _id: "repair-fixture" as any }} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} /></Profiler></MemoryRouter></ConvexProviderWithAuth>); });
    await opened();
    const feed = host.querySelector<HTMLElement>("[data-sv-feed]")!;
    await act(async () => {
      feed.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -800, bubbles: true }));
      feed.scrollTop -= 800;
    });
    await settle();
    const rows = [...host.querySelectorAll<HTMLElement>("[data-vkey]")];
    expect(rows.length).toBeGreaterThan(2);
    const container = rows[0].parentElement!;
    const tracked = new Set(rows);
    const parentHeights: string[] = [];
    for (const row of rows) sizes.set(row, height(row) + 8);
    onHeightRead = el => { if (tracked.has(el)) parentHeights.push(container.style.height); };
    await act(async () => {
      for (const tick of repairTicks) tick();
      onHeightRead = undefined;
    });
    expect(parentHeights.length).toBe(rows.length);
    expect(new Set(parentHeights).size).toBe(1);
    expect(container.style.height).not.toBe(parentHeights[0]);
  } finally {
    onHeightRead = undefined;
    await act(() => root.unmount()); host.remove();
  }
}, 30_000);

test("fold mode draws the person's message and what the agent said, as bubbles, and nothing else", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const say = { id: "say-1", name: "Bash", input: JSON.stringify({ command: `cast say "One funnel: introductions per week."` }) };
  const data = { ...conversation, _id: "fold-clean" as any, messages: [
    { _id: "clean-u1", role: "user", timestamp: 1_000_000, content: "What is your focus?" },
    { _id: "clean-a1", role: "assistant", timestamp: 1_001_000, content: "Let me look at the funnel first.", tool_calls: [say] },
    { _id: "clean-a2", role: "assistant", timestamp: 1_002_000, content: "Said it." },
  ] } as any;
  const view = <ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView conversation={data} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} initialDensity="condensed" foldWorkingTurns openAtTop /></MemoryRouter></ConvexProviderWithAuth>;
  const anchors = (useInboxStore.getState() as any).anchors;
  try {
    // The page asks for fold mode; the seat's own switch decides it.
    await act(async () => { root.render(view); });
    expect(host.textContent).toContain("Let me look at the funnel first.");
    await act(async () => { useInboxStore.setState({ anchors: { ...anchors, "seat-fold": { _id: "seat-fold", conversation_id: "fold-clean", clean_chat: true } } } as any); });
    expect(host.textContent).toContain("What is your focus?");
    expect(host.textContent).toContain("One funnel: introductions per week.");
    expect(host.textContent).not.toContain("Let me look at the funnel first.");
    expect(host.textContent).not.toContain("Said it.");
    expect(host.querySelectorAll("[data-cc-bubble]").length).toBe(2);
  } finally { useInboxStore.setState({ anchors } as any); await act(() => root.unmount()); host.remove(); }
}, 30_000);

test("a view without its header still has the past-messages navigator", async () => {
  // The org drawer passes hideHeader and a role seat folds the header away at
  // rest; the navigator must not live inside the header that goes.
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView conversation={{ ...conversation, _id: "nav-fixture" as any }} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} /></MemoryRouter></ConvexProviderWithAuth>); });
    const nav = host.querySelector("[data-cc-message-nav]");
    expect(nav).not.toBeNull();
    expect(nav!.closest("[data-sv-convhead]")).toBeNull();
  } finally { await act(() => root.unmount()); host.remove(); }
}, 30_000);

test("a decision review opens without moving the reader, and is still open after its row unmounts", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const { currentUser, sessionDecisions } = useInboxStore.getState();
  const dec = (n: number) => ({ _id: `d${n}`, short_id: `sd-${n}`, conversation_id: "review-fixture", session_id: "s1", question: `Question ${n}?`, options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: 1 });
  useInboxStore.setState({ currentUser: { _id: "u1" }, sessionDecisions: { d1: dec(1), d2: dec(2) } } as any);
  const messages = conversation.messages.map((m, i) => i === 60 ? { ...m, content: "Waiting on sd-1 and sd-2." } : m);
  try {
    await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView conversation={{ ...conversation, _id: "review-fixture" as any, messages }} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={false} /></MemoryRouter></ConvexProviderWithAuth>); });
    await opened();
    const feed = host.querySelector<HTMLElement>("[data-sv-feed]")!;
    const scrollTo = async (top: number) => {
      await act(async () => {
        feed.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: top - feed.scrollTop, bubbles: true }));
        feed.scrollTop = top;
      });
      await settle();
    };
    const bar = () => host.querySelector<HTMLElement>("[data-message-decision-review]");
    const row = () => bar()!.closest<HTMLElement>("[data-vkey]")!;
    const press = () => act(async () => { bar()!.querySelector("button")!.click(); });
    for (let top = feed.scrollTop; !bar() && top > 0; top -= 200) await scrollTo(top);
    // The row starts above the top edge, as a long message half scrolled past does.
    const start = () => Number.parseFloat(row().style.top || /translateY\(([\d.]+)px/.exec(row().style.transform)?.[1] || "NaN");
    await scrollTo(start() + 20);
    const grow = (px: number) => act(async () => { keyedSizes.set(row().dataset.vkey!, px); reportAllBoxes(); });
    const at = feed.scrollTop;
    expect(at).toBeGreaterThan(start());
    await press();
    await grow(700);
    // One card at a time, a tab for each decision.
    expect(host.querySelectorAll("[data-decision-tab]").length).toBe(2);
    expect(host.querySelectorAll("[data-decision-card]").length).toBe(1);
    expect(feed.scrollTop).toBe(at);
    // A report that loads long after the press grows the row the same way.
    await wait(900); // Past the 800 ms hold on the clicked row.
    await settle();
    await grow(1100);
    expect(feed.scrollTop).toBe(at);
    await scrollTo(0);
    expect(bar()).toBeNull();
    await scrollTo(at);
    expect(host.querySelectorAll("[data-decision-tab]").length).toBe(2);
    expect(host.querySelectorAll("[data-decision-card]").length).toBe(1);
    // Once the reader is past the bar, growth above them still keeps their place.
    const box = dom.window.HTMLElement.prototype.getBoundingClientRect;
    bar()!.getBoundingClientRect = function () { return { ...box.call(this), top: -80, bottom: -40 } as DOMRect; };
    const reading = feed.scrollTop;
    await grow(1200);
    expect(feed.scrollTop).toBe(reading + 100);
  } finally { useInboxStore.setState({ currentUser, sessionDecisions } as any); keyedSizes.clear(); await act(() => root.unmount()); host.remove(); }
}, 30_000);

test("outgoing handoff notice sits inside a positioned tail wrapper above the virtualizer and navigates on click", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const targetId = "handoff-target-conv";
  const prevNav = useInboxStore.getState().pendingNavigateId;
  try {
    await act(async () => {
      root.render(
        <ConvexProviderWithAuth client={client} useAuth={useAuth}>
          <MemoryRouter>
            <ConversationView
              conversation={{
                ...conversation,
                _id: "handoff-tail-fixture" as any,
                handed_off_to_details: { conversation_id: targetId, short_id: "jx7mq99", title: "Merge queue" },
              }}
              commits={empty}
              pullRequests={empty}
              backHref="/"
              hideHeader
              showMessageInput={false}
              isOwner={false}
            />
          </MemoryRouter>
        </ConvexProviderWithAuth>,
      );
    });
    const notice = host.querySelector<HTMLElement>('[data-session-handoff="outgoing"]');
    expect(notice).not.toBeNull();
    // Negative marginTop pulls tail items into the virtualizer's trailing
    // paddingEnd; the wrapper must stay positioned (`relative`) so the
    // positioned virtualizer box does not intercept clicks on the link.
    const tail = notice!.closest<HTMLElement>("[data-conversation-tail]");
    expect(tail).not.toBeNull();
    expect(tail!.classList.contains("relative")).toBe(true);
    expect(Number.parseFloat(tail!.style.marginTop)).toBeLessThan(0);
    const link = notice!.querySelector<HTMLAnchorElement>("a")!;
    expect(link.textContent).toContain("Merge queue");
    await act(async () => { link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(useInboxStore.getState().pendingNavigateId).toBe(targetId);
  } finally {
    useInboxStore.setState({ pendingNavigateId: prevNav } as any);
    await act(() => root.unmount());
    host.remove();
  }
}, 30_000);

// A session's clean chat (conversations.clean_chat): its owner sees their
// message and what the agent said; the working notes around it draw nothing.
// The switch is the owner's, so anyone else reads the whole transcript.
for (const isOwner of [true, false]) test(`a session with clean chat on reads ${isOwner ? "clean for its owner" : "whole for anyone else"}`, async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const session = {
    ...conversation, _id: `clean-${isOwner}` as any, session_id: "a1b2c3d4-0000-0000-0000-000000000000", agent_type: "claude_code", clean_chat: true, message_count: 4,
    messages: [
      { _id: `clean-${isOwner}-1`, role: "user", timestamp: 1_000_000, content: "How is the badge fix going?" },
      { _id: `clean-${isOwner}-2`, role: "assistant", timestamp: 1_001_000, content: "Reading the inbox counter first." },
      { _id: `clean-${isOwner}-3`, role: "assistant", timestamp: 1_002_000, content: "", tool_calls: [{ id: "say-1", name: "Bash", input: JSON.stringify({ command: `cast say "The badge counts stashed rows."` }) }] },
      { _id: `clean-${isOwner}-4`, role: "assistant", timestamp: 1_003_000, content: "Told them the cause." },
    ],
  } as ConversationData;
  try {
    await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ConversationView conversation={session} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner={isOwner} /></MemoryRouter></ConvexProviderWithAuth>); });
    await opened();
    const text = host.textContent ?? "";
    expect(text).toContain("How is the badge fix going?");
    expect(text).toContain("The badge counts stashed rows.");
    expect(text.includes("Reading the inbox counter first.")).toBe(!isOwner);
    expect(text.includes("Told them the cause.")).toBe(!isOwner);
  } finally { await act(() => root.unmount()); host.remove(); }
});

// Clean chat is a view of its own: whatever density is picked, it draws the
// chat and folds nothing. The density shortcut rests meanwhile, so the pick is
// what comes back once clean chat is off, and the shortcut works again.
for (const density of ["full", "condensed", "compact", "story", "summary"] as const) test(`clean chat over ${density} shows every answer, and turning it off restores ${density}`, async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const say = (id: string, words: string) => [{ id, name: "Bash", input: JSON.stringify({ command: `cast say "${words}"` }) }];
  const session = {
    ...conversation, _id: `clean-${density}` as any, session_id: "a1b2c3d4-0000-0000-0000-000000000001", agent_type: "claude_code", message_count: 6,
    messages: [
      { _id: `${density}-1`, role: "user", timestamp: 1_000_000, content: "How is the badge fix going?" },
      { _id: `${density}-2`, role: "assistant", timestamp: 1_001_000, content: "", tool_calls: say("say-1", "The badge counts stashed rows.") },
      { _id: `${density}-3`, role: "assistant", timestamp: 1_002_000, content: "Told them the cause." },
      { _id: `${density}-4`, role: "user", timestamp: 1_003_000, content: "Is it tested?" },
      { _id: `${density}-5`, role: "assistant", timestamp: 1_004_000, content: "Noting the test.", tool_calls: say("say-2", "The test passes.") },
    ],
  } as ConversationData;
  const show = (clean_chat: boolean) => act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ShortcutProvider><ConversationView conversation={{ ...session, clean_chat } as ConversationData} commits={empty} pullRequests={empty} backHref="/" hideHeader showMessageInput={false} isOwner initialDensity={density} /></ShortcutProvider></MemoryRouter></ConvexProviderWithAuth>); });
  const cycleDensity = () => act(async () => { dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "C", code: "KeyC", shiftKey: true, [isMac ? "metaKey" : "ctrlKey"]: true, bubbles: true, cancelable: true })); });
  const drawn = () => host.querySelector("[data-sv-feed]")!.getAttribute("data-cc-density");
  const palette = () => getPaletteSessionCommands(session._id).map((command) => command.key);
  const expectClean = () => {
    const text = host.textContent ?? "";
    for (const words of ["How is the badge fix going?", "The badge counts stashed rows.", "Is it tested?", "The test passes."]) expect(text).toContain(words);
    for (const note of ["Told them the cause.", "Noting the test."]) expect(text).not.toContain(note);
    expect(palette()).not.toContain("view_density");
  };
  try {
    await show(true);
    await opened();
    expectClean();
    for (let press = 0; press < 4; press++) await cycleDensity();
    expectClean();
    await show(false);
    await opened();
    const text = host.textContent ?? "";
    if (density === "story" || density === "summary") {
      expect(text).toMatch(density === "story" ? /story of this session|retell/ : /Distilling the session|summarize/);
      expect(text).not.toContain("The badge counts stashed rows.");
    } else {
      for (const note of ["Told them the cause.", "Noting the test."]) expect(text).toContain(note);
      expect(drawn()).toBe(density);
    }
    expect(palette()).toContain("view_density");
    await cycleDensity();
    expect(drawn()).toBe(({ full: "condensed", condensed: "compact", compact: "full", story: "condensed", summary: "condensed" } as const)[density]);
  } finally { await act(() => root.unmount()); host.remove(); }
});
