import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-105495: the diff panel opened in one conversation must not come back as
// an empty "No changes yet" pane beside a later conversation that has no file
// changes. Mounted the way the inbox mounts a conversation (InboxConversation
// → ConversationDiffLayout), desktop width.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/inbox", pretendToBeVisual: true });
const w = dom.window as any;
Object.defineProperty(w, "innerWidth", { value: 1400, configurable: true });
w.HTMLElement.prototype.scrollTo = function () {};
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
  ResizeObserver: NoopObserver, IntersectionObserver: NoopObserver, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
  cancelAnimationFrame: (id: any) => clearTimeout(id),
  requestIdleCallback: (cb: any) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0),
  cancelIdleCallback: (id: any) => clearTimeout(id),
  CSS: { escape: (s: string) => s.replace(/["\\]/g, "\\$&") },
  IS_REACT_ACT_ENVIRONMENT: true,
});
w.ResizeObserver = NoopObserver;
w.IntersectionObserver = NoopObserver;
const realError = console.error;
console.error = (...args: unknown[]) => { if (String(args[0]).includes("not wrapped in act")) return; realError(...args); };

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ConvexProviderWithAuth } = await import("convex/react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { useDiffViewerStore } = await import("../../store/diffViewerStore");
const { InboxConversation } = await import("../../app/inbox/QueuePageClient");

const convex = {
  clearAuth() {},
  setAuth(_f: unknown, onChange?: (a: boolean) => void) { queueMicrotask(() => onChange?.(true)); },
  watchQuery() { return { onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined }; },
  query: () => new Promise(() => {}),
  mutation: () => Promise.resolve(null),
  action: () => Promise.resolve(null),
  connectionState: () => ({ isWebSocketConnected: true, hasInflightRequests: false, hasEverConnected: true, connectionCount: 1 }),
  subscribeToConnectionState: () => () => {},
  prewarmQuery() {},
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: true, fetchAccessToken: async () => "t" });

const ME = "user_diff_carry";
const WITH = "jx7" + "a".repeat(29);
const WITHOUT = "jx7" + "b".repeat(29);
const T = Date.now() - 60_000;
const mid = (c: string, n: number) => `${c.slice(0, 20)}m${String(n).padStart(11, "0")}`;

afterAll(() => {
  console.error = realError;
  closeDomWindow(dom);
  restoreGlobals();
});

function seed() {
  (useInboxStore.getState() as any)._setDispatch?.(async () => undefined);
  useInboxStore.setState((s: any) => ({
    sessions: {}, conversations: {}, messages: {}, pendingMessages: {}, drafts: {},
    teams: [], currentUser: { _id: ME, name: "Tester" }, clientStateInitialized: true,
    clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), diff_panel_open: false } },
  }) as any);
  const session = (id: string, title: string) => ({
    _id: id, session_id: `s-${id}`, title, user_id: ME, agent_type: "claude_code", status: "active", is_idle: true,
    message_count: 3, updated_at: T, started_at: T - 100_000, last_heartbeat: Date.now(), project_path: "/src/p", git_branch: "main",
  });
  useInboxStore.getState().syncTable("sessions", [session(WITH, "Edits a file"), session(WITHOUT, "Only talks")] as any);
  useInboxStore.getState().setMessages(WITH, [
    { _id: mid(WITH, 0), conversation_id: WITH, role: "user", content: "Rename x to y.", timestamp: T },
    { _id: mid(WITH, 1), conversation_id: WITH, role: "assistant", content: "Renaming it now.", tool_calls: [{ id: "tu1", name: "Edit", input: JSON.stringify({ file_path: "/src/p/a.ts", old_string: "const x = 1;", new_string: "const y = 1;" }) }], timestamp: T + 1_000, model: "claude-opus-4" },
    { _id: mid(WITH, 2), conversation_id: WITH, role: "user", content: "", tool_results: [{ tool_use_id: "tu1", content: "ok" }], timestamp: T + 2_000 },
  ] as any, { initialized: true } as any);
  useInboxStore.getState().setMessages(WITHOUT, [
    { _id: mid(WITHOUT, 0), conversation_id: WITHOUT, role: "user", content: "Which plan should we pick?", timestamp: T },
    { _id: mid(WITHOUT, 1), conversation_id: WITHOUT, role: "assistant", content: "I would pick the second plan.", timestamp: T + 1_000, model: "claude-opus-4" },
  ] as any, { initialized: true } as any);
}

const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

async function mount(sessionId: string, text: string) {
  const host = w.document.createElement("div");
  w.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <ConvexProviderWithAuth client={convex} useAuth={useAuth}>
        <MemoryRouter>
          <InboxConversation sessionId={sessionId} isIdle autoFocusInput={false} />
        </MemoryRouter>
      </ConvexProviderWithAuth>,
    );
  });
  const deadline = Date.now() + 20_000;
  while (!host.textContent!.includes(text)) {
    if (Date.now() > deadline) throw new Error(`conversation ${sessionId} never painted: ${host.textContent!.slice(0, 400)}`);
    await tick(20);
  }
  await tick(300);
  return { host, unmount: () => act(async () => { root.unmount(); host.remove(); }) };
}

const diffPanelShown = (host: HTMLElement) => !!host.querySelector("#diff-panel, [data-panel-id='diff-panel'], [data-panel][id='diff-panel']") || !!host.querySelector(".cc-split");

test("a diff panel opened in one conversation does not reappear empty beside a conversation with no changes", async () => {
  seed();

  // Open the diff in a conversation that edited a file: the panel shows there.
  const a = await mount(WITH, "Edits a file");
  await act(async () => { useDiffViewerStore.getState().setDiffPanelOpen(true); });
  await tick(300);
  expect(useDiffViewerStore.getState().changes.length).toBeGreaterThan(0);
  expect(diffPanelShown(a.host)).toBe(true);
  await a.unmount();

  // Then open a conversation with no file changes: no empty diff pane beside it.
  const b = await mount(WITHOUT, "Only talks");
  expect(useDiffViewerStore.getState().changes.length).toBe(0);
  expect(b.host.textContent).not.toContain("No changes yet");
  expect(b.host.querySelector('[title="Close panel"]')).toBeNull();
  expect(diffPanelShown(b.host)).toBe(false);
  await b.unmount();
}, 60_000);
