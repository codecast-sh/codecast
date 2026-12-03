// ct-105327: a person who selects part of an agent's answer to pass it on to
// the team looks at the selection toolbar, which offered only "Quote into
// reply" (and "Open in Files"). The per-message "Send to chat" lives on a hover
// icon and the right-click menu, so they retyped the answer into #team by hand.
// With team chat on, the toolbar that appears over a selection in an answer
// must offer "Send to chat", and pressing it must open the forward flow for
// that answer's link carrying the selected text. With chat off it must not.
// Run: bun test components/__tests__/selectionSendToChat.mount.test.tsx
import { afterEach, describe, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const forwarded: any[] = [];
const realForward = { ...(await import("../../lib/forwardToChat")) };
mock.module("../../lib/forwardToChat", () => ({
  ...realForward,
  openForwardToChat: (payload: any) => { forwarded.push(payload); },
}));

const MSG = "m1234567890abcdef";
const CONV = "conv1234567890123456789012345678";
const ANSWER = "Yes, one is built, but it's turned off in production, so anyone who calls doesn't reach a person.";

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; forwarded.length = 0; });

async function mountWithSelection(chatOn: boolean) {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="msg-${MSG}"><div class="cc-msg-review"><div class="cc-content"><p id="answer">${ANSWER}</p></div></div></div>
      <div id="root"></div></body></html>`,
    { url: "https://local.codecast.sh" },
  );
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "ShadowRoot", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  // jsdom lays nothing out; the toolbar positions at the selection's rect.
  (dom.window as any).Range.prototype.getBoundingClientRect = () => ({ left: 100, top: 200, width: 80, height: 16, right: 180, bottom: 216, x: 100, y: 200 });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;
  const { SelectionQuoteToolbar } = await import("../SelectionQuoteToolbar");
  const { TeamFeatureOverride } = await import("../../lib/teamFeatures");

  const root = createRoot(document.getElementById("root")!);
  act(() => {
    root.render(
      React.createElement(TeamFeatureOverride.Provider, { value: { chat: chatOn } },
        React.createElement(SelectionQuoteToolbar, { conversationId: CONV }),
      ),
    );
  });

  // Select the first sentence of the answer, the way a drag would.
  const text = document.getElementById("answer")!.firstChild!;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 50);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  await act(async () => {
    document.dispatchEvent(new dom.window.Event("mouseup"));
    await new Promise((r) => setTimeout(r, 200));
  });

  cleanup = () => { act(() => root.unmount()); closeDomWindow(dom); };
  const buttons = () => Array.from(document.querySelectorAll(".cc-sel-toolbar button")) as HTMLButtonElement[];
  return { buttons, act, selected: ANSWER.slice(0, 50) };
}

describe("selection toolbar: Send to chat (ct-105327)", () => {
  test("with chat on, a selection in an answer offers Send to chat, and it forwards that answer with the selected text", async () => {
    const { buttons, act, selected } = await mountWithSelection(true);
    const labels = buttons().map((b) => b.textContent ?? "");
    expect(labels.some((l) => l.includes("Quote into reply"))).toBe(true); // toolbar is up
    const send = buttons().find((b) => /send to chat/i.test(b.textContent ?? ""));
    expect(send, `toolbar offers only: ${JSON.stringify(labels)}`).toBeDefined();
    act(() => { send!.click(); });
    expect(forwarded.length).toBe(1);
    expect(forwarded[0].url).toContain(`/conversation/${CONV}`);
    expect(forwarded[0].url).toContain(MSG);
    expect(JSON.stringify(forwarded[0])).toContain(selected);
  });

  test("with chat off, the toolbar offers no Send to chat", async () => {
    const { buttons } = await mountWithSelection(false);
    const labels = buttons().map((b) => b.textContent ?? "");
    expect(labels.some((l) => l.includes("Quote into reply"))).toBe(true);
    expect(labels.some((l) => /send to chat/i.test(l))).toBe(false);
  });
});
