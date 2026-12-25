// An answer in the person's own words, given from a card inside the asking
// session's own conversation, in the real conversation view: the session is on
// screen already, so it comes back to the inbox and nothing opens. A split
// stage asks for no pane, the tab keeps its address, and the thread's next
// blocking ask comes up as the full sheet, as it does after an option pick. The
// line's Expectations page draws the same pane around one decision, and the
// person stays on that page too.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// Mounts the real conversation view; a loaded machine passes bun's 5s default.
setDefaultTimeout(60_000);

const C = "c".repeat(32);
const CONVERSATION = `/conversation/${C}`;
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: `http://localhost${CONVERSATION}`, pretendToBeVisual: true });
const w = dom.window as any;
// jsdom lays nothing out: every element is 50px, the feed 800px, so the feed draws its rows.
const heightOf = (el: Element) => (el.hasAttribute("data-sv-feed") ? 800 : (el as HTMLElement).style?.height === "0px" ? 0 : 50);
const size = (value: (el: HTMLElement) => number) => ({ get(this: HTMLElement) { return value(this); }, configurable: true });
Object.defineProperties(w.HTMLElement.prototype, {
  offsetHeight: size(heightOf), clientHeight: size(heightOf), scrollHeight: size(heightOf),
  offsetWidth: size(() => 700), clientWidth: size(() => 700), scrollWidth: size(() => 700),
});
w.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  const h = heightOf(this);
  return { x: 0, y: 0, top: 0, left: 0, right: 700, bottom: h, width: 700, height: h, toJSON() {} };
};
w.HTMLElement.prototype.scrollTo = () => {};
w.HTMLElement.prototype.scrollIntoView = () => {};
w.HTMLCanvasElement.prototype.getContext = () => ({ font: "", measureText: (t: string) => ({ width: t.length * 7 }) });
class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, sessionStorage: w.sessionStorage,
  location: w.location, history: w.history, indexedDB, IDBKeyRange,
  HTMLElement: w.HTMLElement, HTMLTextAreaElement: w.HTMLTextAreaElement, HTMLInputElement: w.HTMLInputElement, HTMLAnchorElement: w.HTMLAnchorElement,
  Element: w.Element, Node: w.Node, Text: w.Text, Document: w.Document, DocumentFragment: w.DocumentFragment, ShadowRoot: w.ShadowRoot, SVGElement: w.SVGElement,
  Event: w.Event, CustomEvent: w.CustomEvent, KeyboardEvent: w.KeyboardEvent, MouseEvent: w.MouseEvent, WheelEvent: w.WheelEvent, FocusEvent: w.FocusEvent,
  MutationObserver: w.MutationObserver, DOMRect: w.DOMRect, DOMParser: w.DOMParser, customElements: w.customElements, getComputedStyle: w.getComputedStyle.bind(w),
  ResizeObserver: NoopObserver, IntersectionObserver: NoopObserver,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
  cancelAnimationFrame: (id: any) => clearTimeout(id),
  requestIdleCallback: (cb: any) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0),
  cancelIdleCallback: (id: any) => clearTimeout(id),
  CSS: { escape: (s: string) => s.replace(/["\\]/g, "\\$&") },
  IS_REACT_ACT_ENVIRONMENT: true,
});
w.ResizeObserver = NoopObserver;
w.IntersectionObserver = NoopObserver;

const { createRoot } = await import("react-dom/client");
const { ConvexProviderWithAuth } = await import("convex/react");
const { MemoryRouter, useLocation } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { InboxConversation } = await import("../../../app/inbox/QueuePageClient");
const { DecisionSession } = await import("../../line/widgets/DecisionSession");

// A Convex client that confirms the caller and answers nothing.
const convex = {
  clearAuth() {}, prewarmQuery() {},
  setAuth(_fetch: unknown, onChange?: (authenticated: boolean) => void) { queueMicrotask(() => onChange?.(true)); },
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined }),
  query: () => new Promise(() => {}), mutation: async () => null, action: async () => null,
  connectionState: () => ({ isWebSocketConnected: true, hasInflightRequests: false, hasEverConnected: true, connectionCount: 1 }),
  subscribeToConnectionState: () => () => {},
} as any;
const auth = { isLoading: false, isAuthenticated: true, fetchAccessToken: async () => "t" };
const useAuth = () => auth;

const s = () => useInboxStore.getState() as any;
const owner = {};
s()._setDispatch(async () => null, { owner });
const prior = useInboxStore.getState();
afterAll(() => { useInboxStore.setState(prior, true); s()._clearDispatch(owner); closeDomWindow(dom); restoreGlobals(); });

const U = "u".repeat(32);
const D1 = `${"d".repeat(31)}1`;
const D2 = `${"d".repeat(31)}2`;
const LINE = "/line/expectations";
const SURFACES = {
  "the session's pane": { path: CONVERSATION, pane: <InboxConversation sessionId={C} isIdle autoFocusInput={false} /> },
  "the line's Expectations page": { path: LINE, pane: <DecisionSession id="sd-1" /> },
};
const stages = (path: string) => ({
  "a split stage": {
    id: "tab_1", title: "CEO", path, createdAt: 0, focusedLeafId: "left",
    layout: { type: "split", id: "b", dir: "row", sizes: [50, 50], children: [{ type: "leaf", id: "left", path }, { type: "leaf", id: "right", path: "/tasks" }] },
  },
  "an unsplit tab": { id: "tab_1", title: "CEO", path, createdAt: 0 },
});

let address = "";
function Address() { const l = useLocation(); address = l.pathname + l.search; return null; }
const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

async function openPane(tab: object, { path, pane }: { path: string; pane: React.ReactNode }) {
  const now = Date.now();
  const ask = (id: string, n: number) => ({
    _id: id, short_id: `sd-${n}`, conversation_id: C, session_id: "s1", question: `Question ${n}?`, options: [{ label: "Hold" }, { label: "Send" }],
    blocking: true, status: "pending", kind: "single", created_at: now - 60_000 + n, asked_user_ids: [U],
  });
  useInboxStore.setState({
    currentUser: { _id: U, name: "Ashot" }, clientStateInitialized: true, tabs: [tab], activeTabId: "tab_1", stagePick: null,
    currentSessionId: null, viewingDismissedId: null, pendingNavigateId: null, currentConversation: {},
    sessions: {}, conversations: {}, messages: {}, pendingMessages: {}, pending: {}, drafts: {}, decisionDetails: {}, sessionDecisions: {},
  } as any);
  s().syncTable("sessions", [{ _id: C, session_id: "s1", title: "CEO", user_id: U, agent_type: "claude_code", status: "active", is_idle: true, message_count: 3, updated_at: now, started_at: now - 100_000, project_path: "/src/p", inbox_stashed_at: now - 5_000 }]);
  s().syncTable("sessionDecisions", [ask(D1, 1), ask(D2, 2)]);
  s().syncTable("decisionDetails", [{ _id: D1, decision: ask(D1, 1), doc: null, task: null, stack: null, ladder: [], asked_users: [], holder_role: null, grant_offer: null, grant: null }]);
  s().setMessages(C, [
    { _id: "m1", conversation_id: C, role: "user", content: "Handle the emails", timestamp: now - 70_000 },
    { _id: "m2", conversation_id: C, role: "assistant", content: "", tool_calls: [{ id: "t1", name: "Bash", input: JSON.stringify({ command: 'cast decide "Question 1?" -o "Hold" -o "Send"' }) }], timestamp: now - 60_000 },
    { _id: "m3", conversation_id: C, role: "user", content: "", tool_results: [{ tool_use_id: "t1", content: "Queued decision sd-1" }], timestamp: now - 59_000 },
  ], { initialized: true });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProviderWithAuth client={convex} useAuth={useAuth}>
      <MemoryRouter initialEntries={[path]}><Address />{pane}</MemoryRouter>
    </ConvexProviderWithAuth>,
  ));
  return { host, card: () => host.querySelector("[data-session-decision]"), close: () => act(async () => { root.unmount(); host.remove(); }) };
}

async function answerFrom(host: Element, within: string) {
  for (let i = 0; i < 200 && !host.querySelector(`${within} [data-own-words] textarea`); i++) await tick(50);
  const box = host.querySelector<HTMLTextAreaElement>(`${within} [data-own-words] textarea`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Hold only the cold ones");
    box.dispatchEvent(new w.Event("input", { bubbles: true }));
  });
  await act(async () => { box.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await tick(50);
}

for (const [surface, at] of Object.entries(SURFACES)) {
  for (const [name, tab] of Object.entries(stages(at.path))) {
    for (const [where, within] of [["the docked card", "[data-session-decision]"], ["the card in the transcript", "[data-cc-decide]"]]) {
      test(`${where} in ${surface}, on ${name}: own words put the session in the inbox, open nothing and bring the next ask up whole`, async () => {
        const { host, card, close } = await openPane(tab, at);
        await answerFrom(host, within);
        expect(s().sessionDecisions[D1].answer_text).toBe("Hold only the cold ones");
        expect(s().sessions[C].inbox_stashed_at).toBeNull();
        expect(s().stagePick).toBeNull();
        expect(s().tabs).toEqual([tab]);
        expect(address).toBe(at.path);
        expect(card()!.querySelector("h1.decision-question")!.textContent).toBe("Question 2?");
        expect(card()!.classList.contains("decision-sheet")).toBe(true);
        await close();
      });
    }
  }
}
