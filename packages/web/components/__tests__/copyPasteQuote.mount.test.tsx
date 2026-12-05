import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: noop, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// ct-105898: a person answering an agent passage by passage copies a passage
// out of the agent's message and pastes it into the composer. That paste
// should become the same quote card "Quote into reply" makes (tied to the
// message and paragraph it came from), not plain text in the draft. Text from
// anywhere else still pastes as text.
//
// The transcript is a bare `.cc-msg-review` body inside `#msg-<id>`, the shape
// lib/quoteSelection resolves. Mounted beside the composer: the selection
// toolbar, the surface that already owns quoting a selection. If the fix
// listens for the copy somewhere else, mount that here instead.
// Run: bun test components/__tests__/copyPasteQuote.mount.test.tsx

// lib/quoteSelection checks `instanceof ShadowRoot` (canvas hosts).
const hadShadowRoot = "ShadowRoot" in globalThis;
(globalThis as any).ShadowRoot = w.ShadowRoot;

afterAll(() => {
  if (!hadShadowRoot) delete (globalThis as any).ShadowRoot;
  closeDomWindow(dom);
  restoreGlobals();
});

// jsdom lays nothing out; resolveQuoteSelection refuses a zero-size rect.
w.Range.prototype.getBoundingClientRect = () => ({ left: 10, top: 200, width: 120, height: 16, right: 130, bottom: 216, x: 10, y: 200, toJSON() {} });
w.Range.prototype.getClientRects = () => [] as any;

let run = 0;
const PASSAGE = "Pinned: $10,000 of revenue per closed deal, whatever kind of deal it is, until we have real data.";

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).action = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_quote_test", name: "Tester" } as any } as any);
});

const settle = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

function clipboard(initial: Record<string, string> = {}) {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    types: Object.keys(data),
    items: Object.entries(data).map(([type, v]) => ({ kind: "string", type, getAsFile: () => null, getAsString: (cb: (s: string) => void) => cb(v) })),
    getData: (t: string) => data[t] ?? "",
    setData: (t: string, v: string) => { data[t] = v; },
    files: [] as File[],
  };
}

function clipEvent(type: "copy" | "paste", cd: ReturnType<typeof clipboard>) {
  const e = new w.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: cd });
  return e as Event;
}

async function mount() {
  const convId = `jx70000000000000000000000quote${run++}`.padEnd(32, "x");
  const { MessageInput } = await import("../MessageInput");
  const { SelectionQuoteToolbar } = await import("../SelectionQuoteToolbar");
  const transcript = w.document.createElement("div");
  transcript.innerHTML =
    `<div id="msg-m_agent1"><div class="cc-msg-review"><div class="cc-content">` +
    `<p>Here is the plan for revenue.</p><p id="target">${PASSAGE}</p><p>The chain from any deal follows.</p>` +
    `</div></div></div>`;
  w.document.body.appendChild(transcript);
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <SelectionQuoteToolbar conversationId={convId} />
        <MessageInput conversationId={convId} status="active" agentType="claude_code" />
      </ConvexProvider>,
    );
  });
  const cleanup = async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    transcript.remove();
    w.getSelection()?.removeAllRanges();
  };
  return { convId, transcript, textarea: () => container.querySelector("textarea")!, cleanup };
}

/** Selects the agent's passage and copies it, the way Cmd+C does. */
async function copyPassage(transcript: HTMLElement) {
  const p = transcript.querySelector("#target")!;
  const range = w.document.createRange();
  range.selectNodeContents(p);
  const sel = w.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  await act(async () => { w.document.dispatchEvent(new w.Event("selectionchange")); });
  await settle(150);
  // The fixture resolves the way the app does: the existing toolbar offers the quote.
  expect(w.document.body.textContent).toContain("Quote into reply");
  const cd = clipboard();
  const copy = clipEvent("copy", cd);
  await act(async () => { p.dispatchEvent(copy); });
  // The browser's default copy puts the selection's text on the clipboard.
  if (!copy.defaultPrevented) cd.setData("text/plain", PASSAGE);
  // Focus moves to the composer, as it does when the person clicks into it.
  sel.removeAllRanges();
  await act(async () => { w.document.dispatchEvent(new w.Event("selectionchange")); });
  return cd;
}

async function paste(el: HTMLTextAreaElement, text: string) {
  const e = clipEvent("paste", clipboard({ "text/plain": text }));
  await act(async () => { el.dispatchEvent(e); });
  await settle();
  return e;
}

test("pasting a passage copied from the agent's message makes a quote card tied to its paragraph", async () => {
  const m = await mount();
  try {
    const cd = await copyPassage(m.transcript);
    expect(cd.getData("text/plain")).toContain(PASSAGE);
    const e = await paste(m.textarea(), cd.getData("text/plain"));
    const cards = useInboxStore.getState().reviewComments[m.convId] ?? [];
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ messageId: "m_agent1", blockIndex: 1 });
    expect(cards[0].quote).toContain(PASSAGE);
    // The passage does not also land in the draft as text.
    expect(e.defaultPrevented).toBe(true);
    expect(m.textarea().value).not.toContain(PASSAGE);
  } finally {
    await m.cleanup();
  }
});

test("text from outside the app still pastes as plain text", async () => {
  const m = await mount();
  try {
    const e = await paste(m.textarea(), PASSAGE);
    expect(useInboxStore.getState().reviewComments[m.convId] ?? []).toHaveLength(0);
    expect(e.defaultPrevented).toBe(false);
  } finally {
    await m.cleanup();
  }
});

test("a copy from the agent followed by pasting different text stays plain text", async () => {
  const m = await mount();
  try {
    await copyPassage(m.transcript);
    const e = await paste(m.textarea(), "something I copied from my editor");
    expect(useInboxStore.getState().reviewComments[m.convId] ?? []).toHaveLength(0);
    expect(e.defaultPrevented).toBe(false);
  } finally {
    await m.cleanup();
  }
});
