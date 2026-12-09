// ct-107599: a person who wants to correct a message they already sent can
// bring it back into the composer from the message itself, instead of
// selecting it out of the transcript, copying, pasting and editing it.
//
// A sent message, in both layouts (the classic row and clean mode's bubble),
// offers an edit / back-to-composer action in its hover toolbar and its
// right-click menu. Choosing it hands the message's exact text to that
// conversation's composer (its kept draft or its one-shot composer seed) and
// never goes through the clipboard.
// Run: bun test components/conversation/__tests__/recallSentMessage.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const clipboardWrites: string[] = [];
Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async (t: string) => { clipboardWrites.push(t); } }, configurable: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

// The real menu is a Radix dropdown positioned by floating-ui, which jsdom
// cannot lay out; this stand-in draws the same items inline once opened.
const realCtx = { ...(await import("../../ui/context-menu")) };
mock.module("../../ui/context-menu", () => ({
  ...realCtx,
  ContextMenu: ({ state, children }: any) => state.menu ? <div role="menu">{children(state.menu.payload)}</div> : null,
  CtxItem: ({ children, onSelect, disabled }: any) => <div role="menuitem" aria-disabled={disabled || undefined} onClick={(e: any) => onSelect?.(e)}>{children}</div>,
  CtxSeparator: () => <hr />,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T) => T = (React as any).act;
const { useInboxStore } = await import("../../../store/inboxStore");
const { UserPrompt } = await import("../blocks/turnBlocks");

const CONV = "recallconv".padEnd(32, "0");
const SENT = "okay lets move more workflows into this ignore 8x runners";
const RECALL = /edit|composer|recall/i;

function seed() {
  clipboardWrites.length = 0;
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, session_id: "s-r", agent_type: "claude_code", title: "Runners", message_count: 2, updated_at: Date.now() } },
    conversations: {},
    pending: {},
    pendingMessages: {},
    drafts: {},
    composerPrefill: null,
  } as any);
}

function mount(bubble: boolean) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <MemoryRouter>
      <UserPrompt content={SENT} timestamp={Date.now() - 60_000} messageId="m-sent" messageUuid="uuid-sent" conversationId={CONV as any} collapsed={false} bubble={bubble} onForkFromMessage={() => {}} />
    </MemoryRouter>,
  ));
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

const labelOf = (el: Element) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`;

// What the composer for CONV would receive: its kept draft or its one-shot seed.
function handedToComposer(): string {
  const s = useInboxStore.getState() as any;
  const seedReq = s.composerPrefill && s.composerPrefill.convId === CONV ? `${s.composerPrefill.fill ?? ""}${s.composerPrefill.add ?? ""}` : "";
  const draft = s.drafts?.[CONV]?.draft_message ?? s.getDraft?.(CONV)?.draft_message ?? "";
  return `${seedReq}\n${draft}`;
}

for (const bubble of [false, true]) {
  const layout = bubble ? "clean-mode bubble" : "classic row";

  test(`${layout}: the hover toolbar offers to bring a sent message back into the composer, with its exact text and no clipboard`, () => {
    seed();
    const { host, unmount } = mount(bubble);
    const buttons = [...host.querySelectorAll("button")];
    const recall = buttons.find((b) => RECALL.test(labelOf(b)));
    expect({ layout, recallAction: recall ? labelOf(recall).trim() : null, toolbar: buttons.map((b) => (b.getAttribute("aria-label") ?? b.getAttribute("title") ?? "").trim()).filter(Boolean) })
      .toEqual({ layout, recallAction: expect.any(String), toolbar: expect.any(Array) });
    act(() => { recall!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    expect(handedToComposer()).toContain(SENT);
    expect(clipboardWrites).toEqual([]);
    unmount();
  });

  test(`${layout}: the right-click menu offers to bring a sent message back into the composer`, () => {
    seed();
    const { host, unmount } = mount(bubble);
    const row = host.querySelector("[data-cc-message=user]")!;
    act(() => { row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
    const items = [...host.querySelectorAll("[role=menuitem]")];
    expect(items.length).toBeGreaterThan(0); // the menu opened (Copy message, Fork…)
    const names = items.map((i) => (i.textContent ?? "").trim());
    const recall = items.find((i) => RECALL.test(i.textContent ?? ""));
    expect({ layout, recallItem: recall ? names[items.indexOf(recall)] : null, menu: names })
      .toEqual({ layout, recallItem: expect.any(String), menu: expect.any(Array) });
    act(() => { recall!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    expect(handedToComposer()).toContain(SENT);
    expect(clipboardWrites).toEqual([]);
    unmount();
  });
}
