import { afterAll, beforeEach, expect, test } from "bun:test";

// ct-103796: answering a question card in the inbox (a Needs-you item) leaves
// the view where it is, so the person hunts the sidebar for the next item. The
// composer already has send-and-advance (Alt+Enter → onSendAndAdvance, which
// the inbox wires to advanceToNext); a card answer must take the same path:
// the answer is sent first, then the inbox advances. Mounted as the inbox
// mounts it (InboxConversation → ConversationDiffLayout → ConversationView).
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { messageRowKey } from "../../lib/messageRowKey";


const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/inbox", pretendToBeVisual: true });
const w = dom.window as any;
const VIEWPORT = 800;
const offsets = new WeakMap<Element, number>();
const isFeed = (el: Element) => el.hasAttribute("data-sv-feed");
const heightOf = (el: Element): number => {
  if ((el as HTMLElement).style?.height === "0px") return 0;
  if (isFeed(el)) return VIEWPORT;
  if (el.hasAttribute("data-vkey")) return Math.max(50, (el.textContent ?? "").length);
  return 50;
};
const scrollHeightOf = (el: Element) => (isFeed(el) ? Math.max(VIEWPORT, Number.parseFloat(el.querySelector<HTMLElement>('div[style*="position: relative"][style*="height"]')?.style.height || "0")) : heightOf(el));
const geometry = (value: (el: HTMLElement) => number) => ({ get(this: HTMLElement) { return value(this); }, configurable: true });
Object.defineProperties(w.HTMLElement.prototype, {
  offsetHeight: geometry(heightOf),
  offsetWidth: geometry(() => 700),
  clientHeight: geometry(heightOf),
  clientWidth: geometry(() => 700),
  scrollHeight: geometry(scrollHeightOf),
  scrollWidth: geometry(() => 700),
  offsetTop: geometry(() => 0),
  offsetParent: { get: () => w.document.body, configurable: true },
  scrollTop: {
    get(this: Element) { return offsets.get(this) ?? 0; },
    set(this: HTMLElement, v: number) {
      const next = Math.max(0, Math.min(v, Math.max(0, scrollHeightOf(this) - heightOf(this))));
      if (next === (offsets.get(this) ?? 0)) return;
      offsets.set(this, next);
      queueMicrotask(() => { if (this.isConnected) this.dispatchEvent(new w.Event("scroll")); });
    },
    configurable: true,
  },
});
w.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  const h = heightOf(this);
  return { x: 0, y: 0, top: 0, left: 0, right: 700, bottom: h, width: 700, height: h, toJSON() {} };
};
w.HTMLElement.prototype.scrollTo = function (this: HTMLElement, x: any, y?: number) { this.scrollTop = typeof x === "object" ? x.top ?? this.scrollTop : y ?? 0; };
w.HTMLElement.prototype.scrollIntoView = () => {};
w.HTMLCanvasElement.prototype.getContext = () => ({ font: "", measureText: (t: string) => ({ width: t.length * 7 }) });
class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
const sizeObservers = new Set<SizeObserver>();
class SizeObserver {
  targets = new Set<Element>();
  constructor(private callback: ResizeObserverCallback) { sizeObservers.add(this); }
  report(el: Element) {
    const h = heightOf(el);
    this.callback([{ target: el, contentRect: { height: h, width: 700 }, contentBoxSize: [{ blockSize: h, inlineSize: 700 }], borderBoxSize: [{ blockSize: h, inlineSize: 700 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
  observe(el: Element) { this.targets.add(el); queueMicrotask(() => { if (this.targets.has(el) && el.isConnected) this.report(el); }); }
  unobserve(el: Element) { this.targets.delete(el); }
  disconnect() { this.targets.clear(); sizeObservers.delete(this); }
}
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, sessionStorage: w.sessionStorage,
  location: w.location, history: w.history, indexedDB, IDBKeyRange,
  HTMLElement: w.HTMLElement, HTMLTextAreaElement: w.HTMLTextAreaElement, HTMLInputElement: w.HTMLInputElement, HTMLAnchorElement: w.HTMLAnchorElement,
  Element: w.Element, Node: w.Node, Text: w.Text, Document: w.Document, DocumentFragment: w.DocumentFragment, ShadowRoot: w.ShadowRoot, SVGElement: w.SVGElement,
  Event: w.Event, CustomEvent: w.CustomEvent, KeyboardEvent: w.KeyboardEvent, MouseEvent: w.MouseEvent, WheelEvent: w.WheelEvent, FocusEvent: w.FocusEvent,
  MutationObserver: w.MutationObserver, DOMRect: w.DOMRect, DOMParser: w.DOMParser, customElements: w.customElements, getComputedStyle: w.getComputedStyle.bind(w),
  ResizeObserver: SizeObserver, IntersectionObserver: NoopObserver, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
  cancelAnimationFrame: (id: any) => clearTimeout(id),
  requestIdleCallback: (cb: any) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0),
  cancelIdleCallback: (id: any) => clearTimeout(id),
  CSS: { escape: (s: string) => s.replace(/["\\]/g, "\\$&") },
  IS_REACT_ACT_ENVIRONMENT: true,
});
w.ResizeObserver = SizeObserver;
w.IntersectionObserver = NoopObserver;
const realError = console.error;
console.error = (...args: unknown[]) => { if (String(args[0]).includes("not wrapped in act")) return; realError(...args); };

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ConvexProviderWithAuth } = await import("convex/react");
const { getFunctionName } = await import("convex/server");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { flushSyncPublishes } = await import("../../store/syncTransaction");
const { tickCoarseClocks } = await import("../../hooks/useCoarseNow");
const { InboxConversation } = await import("../../app/inbox/QueuePageClient");

// A Convex client that confirms the caller, answers nothing and records each
// subscription opened.
let subscribed: string[] = [];
let mutated: string[] = [];
const convex = {
  clearAuth() {},
  setAuth(_fetch: unknown, onChange?: (authenticated: boolean) => void) { queueMicrotask(() => onChange?.(true)); },
  watchQuery(q: any) {
    const name = getFunctionName(q);
    return { onUpdate: () => { subscribed.push(name); return () => {}; }, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined };
  },
  query: () => new Promise(() => {}),
  mutation: (m: any) => { mutated.push(typeof m === "string" ? m : getFunctionName(m)); return Promise.resolve(null); },
  action: () => Promise.resolve(null),
  connectionState: () => ({ isWebSocketConnected: true, hasInflightRequests: false, hasEverConnected: true, connectionCount: 1 }),
  subscribeToConnectionState: () => () => {},
  prewarmQuery() {},
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken: async () => "t" });

const ME = "user_question_advance";
const CONV = "jx7" + "q".repeat(29);
const T = Date.now() - 60_000;
const id = (n: number) => `${CONV.slice(0, 20)}m${String(n).padStart(11, "0")}`;

afterAll(() => {
  console.error = realError;
  closeDomWindow(dom);
  restoreGlobals();
});


let sent: string[] = [];
let askN = 0;
function seed(questions: unknown[]) {
  (useInboxStore.getState() as any)._setDispatch?.(async () => undefined);
  useInboxStore.setState((s: any) => ({
    sessions: {}, conversations: {}, messages: {}, pendingMessages: {}, drafts: {}, replyStreams: {},
    teams: [], currentUser: { _id: ME, name: "Tester" }, clientStateInitialized: true,
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}) } },
    sendMessage: (_conv: string, content: string) => { sent.push(content); },
  }) as any);
  useInboxStore.getState().syncTable("sessions", [{
    _id: CONV, session_id: "s-qa", title: "Asking", user_id: ME, agent_type: "claude_code", status: "active", is_idle: true,
    agent_status: "idle", message_count: 2, updated_at: T, started_at: T - 100_000, last_heartbeat: Date.now(), project_path: "/src/p", git_branch: "main",
  }] as any);
  useInboxStore.getState().setMessages(CONV, [
    { _id: id(0), conversation_id: CONV, role: "user", content: "Plan the release.", timestamp: T },
    { _id: id(1), conversation_id: CONV, role: "assistant", content: "Two choices first.", tool_calls: [{ id: `ask-adv-${++askN}`, name: "AskUserQuestion", input: JSON.stringify({ questions }) }], timestamp: T + 1_000, model: "claude-opus-4" },
  ] as any, { initialized: true } as any);
}

const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

async function mount(onSendAndAdvance: () => void) {
  const host = w.document.createElement("div");
  w.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <ConvexProviderWithAuth client={convex} useAuth={useAuth}>
        <MemoryRouter>
          <InboxConversation sessionId={CONV} isIdle={true} autoFocusInput={false} onSendAndAdvance={onSendAndAdvance} />
        </MemoryRouter>
      </ConvexProviderWithAuth>,
    );
  });
  const deadline = Date.now() + 20_000;
  while (!host.textContent!.includes("Which channel?")) {
    if (Date.now() > deadline) throw new Error("question card never painted");
    await tick(20);
  }
  await tick(300);
  const button = (label: RegExp) => {
    const b = [...host.querySelectorAll<HTMLButtonElement>("button")].find((el) => label.test(el.textContent ?? ""));
    if (!b) throw new Error(`no button ${label}`);
    return b;
  };
  const click = (label: RegExp) => act(async () => { button(label).dispatchEvent(new w.MouseEvent("click", { bubbles: true })); });
  return { click, unmount: () => act(async () => { root.unmount(); host.remove(); }) };
}

beforeEach(() => { sent = []; subscribed = []; mutated = []; });

const channel = { question: "Which channel?", header: "Channel", options: [{ label: "Beta (Recommended)" }, { label: "Stable" }] };
const timing = { question: "When?", header: "Timing", options: [{ label: "Today" }, { label: "Monday" }] };

test("Submit answers on a multi-question card sends the answer, then advances the inbox", async () => {
  seed([channel, timing]);
  let advanced = 0;
  const v = await mount(() => { advanced++; });
  await v.click(/^Beta/);
  await v.click(/^Today/);
  await v.click(/^Submit answers/);
  await tick(50);
  expect(sent.length).toBe(1);
  expect(advanced).toBe(1);
  await v.unmount();
});

test("a one-click answer on a single-question card sends the answer, then advances the inbox", async () => {
  seed([channel]);
  let advanced = 0;
  const v = await mount(() => { advanced++; });
  await v.click(/^Stable/);
  await tick(50);
  expect(sent.length).toBe(1);
  expect(advanced).toBe(1);
  await v.unmount();
});
