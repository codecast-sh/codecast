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

// ct-111479: a ~418k-character paste went into the session composer as plain
// message text and was sent as one message, with no size warning and no offer
// to attach it as a file. A paste that size must not reach the agent silently
// as message text: the composer either takes it as an attachment (the paste is
// diverted, as images and files already are) or holds the send so the person
// sees its size first. Run: bun test components/__tests__/composerLargePaste.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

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
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_paste_test", name: "Tester" } as any } as any);
});

const settle = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  (el as any)[propsKey!]?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

/** A text-only clipboard, the way a browser hands a copied log or file body to onPaste. */
function textClipboard(text: string) {
  const item = { kind: "string", type: "text/plain", getAsFile: () => null, getAsString: (cb: (s: string) => void) => cb(text) };
  return {
    items: Object.assign([item], { length: 1 }),
    files: Object.assign([], { length: 0, item: () => null }),
    types: ["text/plain"],
    getData: (t: string) => (t === "text/plain" || t === "text" ? text : ""),
  };
}

let run = 0;
/** Mounts a session composer, pastes `big`, submits, and reports what was sent. */
async function pasteAndSend(big: string) {
  const convId = `jx70000000000000000000000paste${run++}`.padEnd(32, "x");
  const sent: string[] = [];
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={convId} status="active" agentType="claude_code" onGateSend={(content) => { sent.push(content); }} />
      </ConvexProvider>,
    );
  });
  const textarea = container.querySelector("textarea")!;
  expect(textarea).toBeTruthy();

  // Paste. jsdom has no default paste action, so when the composer lets the
  // paste through, insert the text the way the browser would.
  const ev = new w.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: textClipboard(big) });
  await act(async () => { textarea.dispatchEvent(ev); });
  const diverted = ev.defaultPrevented;
  if (!diverted) await act(async () => { typeInto(textarea, big); });
  await settle(400);

  const form = container.querySelector("form")!;
  await act(async () => { form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); });
  await settle(100);

  const sentRawAsText = sent.some((s) => s.length >= big.length && s.includes(big.slice(0, 200)));
  await act(async () => { root.unmount(); });
  container.remove();

  return { diverted, sentRawAsText, sent };
}

test("a ~418k-character paste is not sent silently as one message of text", async () => {
  // The size from the report: 417,734 characters of ordinary text.
  const line = "2026-12-14T05:39:00.000Z INFO worker processed batch id=4821 rows=1000 took=12ms\n";
  const big = line.repeat(Math.ceil(417_734 / line.length)).slice(0, 417_734);
  const r = await pasteAndSend(big);
  // Whatever the fix (attach as a file, or hold the send to show its size),
  // the raw block must not go out as message text on the first send.
  expect({ sentRawAsText: r.sentRawAsText, sentChars: r.sent.map((s) => s.length) })
    .toEqual({ sentRawAsText: false, sentChars: expect.anything() });
});

test("an ordinary paste still goes in as text and sends as typed", async () => {
  const small = "TypeError: cannot read properties of undefined (reading 'id')\n    at render (Row.tsx:42)";
  const r = await pasteAndSend(small);
  expect(r.diverted).toBe(false);
  expect(r.sent).toEqual([small]);
});
