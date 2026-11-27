// ct-102377: on the Threads page a person clicked the text of their own prompt
// in a session card ~180 times and nothing happened. A plain click on a
// prompt's text in an embedded session (SessionInlineThread, which the Threads
// page's session cards draw) opens that session with the clicked message in
// view; a click that ends a text selection opens nothing.
// Run: bun test components/threads/__tests__/promptClickOpens.mount.test.tsx
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/threads" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// No server: every query is still loading. Keep the other exports real.
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useAction: () => async () => null, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

// Every way the fix might navigate is recorded: a router push or the store's requestNavigate.
const pushes: string[] = [];
const router = { push: (h: string) => { pushes.push(h); }, replace: (h: string) => { pushes.push(h); }, back() {}, forward() {}, refresh() {}, prefetch() {} };
const nextNav = await import("next/navigation");
mock.module("next/navigation", () => ({ ...nextNav, useRouter: () => router }));

const SESSION = "jx7session0000000000000000000001";
const MSG = "msg_prompt_1";
const PROMPT = "I want to make an illustrated flowchart hierarchy that demonstrates this intelligent broker system";
const messages = [
  { _id: MSG, role: "user", content: PROMPT, timestamp: Date.now() - 120_000, message_uuid: "u-1" },
  { _id: "msg_reply_1", role: "assistant", content: "Here is a first draft of the flowchart.", timestamp: Date.now() - 60_000, message_uuid: "u-2" },
];
const convMsgs = await import("../../../hooks/useConversationMessages");
mock.module("../../../hooks/useConversationMessages", () => ({
  ...convMsgs,
  useConversationMessages: () => ({ conversation: { _id: SESSION, status: "completed", messages }, hasMoreAbove: false, hasMoreBelow: false }),
}));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { SessionInlineThread } = await import("../../conversation/SessionInlineThread");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const navigations: Array<{ id: string; opts: any }> = [];
beforeEach(() => {
  pushes.length = 0;
  navigations.length = 0;
  const real = useInboxStore.getState().requestNavigate;
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Ashot" },
    requestNavigate: ((id: string, opts?: any) => { navigations.push({ id, opts: opts ?? {} }); void real; }) as any,
  } as any);
});

const session = { _id: SESSION, session_id: "s-1", title: "Broker flowchart", status: "completed", agent_type: "claude_code", user_id: "u1", message_count: 2 } as any;

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<SessionInlineThread session={session} seen={false} composer={false} />));
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

/** The deepest element whose own text holds the prompt: where the person's pointer lands. */
function promptText(host: HTMLElement): Element {
  const all = Array.from(host.querySelectorAll("*")).filter((el) => (el.textContent ?? "").includes(PROMPT.slice(0, 40)));
  const leaf = all.find((el) => !Array.from(el.children).some((c) => (c.textContent ?? "").includes(PROMPT.slice(0, 40))));
  if (!leaf) throw new Error("the prompt's text is not drawn");
  return leaf;
}

function plainClick(el: Element) {
  act(() => {
    el.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 }));
    el.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true, button: 0, detail: 1 }));
    el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
  });
}

/** Opened that session with the clicked message in view, by either navigation path. */
function openedAtPrompt(): boolean {
  return navigations.some((n) => n.id === SESSION && n.opts?.scrollToMessageId === MSG)
    || pushes.some((h) => h.includes(SESSION) && h.includes(MSG));
}

test("a plain click on a prompt's text opens the session at that message", () => {
  const { host, unmount } = mount();
  plainClick(promptText(host));
  expect({ navigations, pushes, opened: openedAtPrompt() }).toMatchObject({ opened: true });
  unmount();
});

test("a click that ends a text selection inside the prompt opens nothing", () => {
  const { host, unmount } = mount();
  const el = promptText(host);
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  plainClick(el);
  expect(openedAtPrompt()).toBe(false);
  expect(window.getSelection()!.toString().length).toBeGreaterThan(0);
  sel.removeAllRanges();
  unmount();
});
