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
// See composerGateSendBatch.mount.test.tsx: entering from ChatMessage closes a module cycle.
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// ct-107276: with a / or @ picker open, Enter accepted the highlighted pick even
// when the typed token already WAS that pick. Accepting only added a space
// (45 -> 46 chars in the replay), the message stayed unsent, and the person
// pressed Enter again ten seconds later. When the pick would change nothing but
// the trailing space, Enter sends. A partial token still completes on Enter.
// Run: bun test components/__tests__/composerEnterCompletePick.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// jsdom lacks these: the picker scrolls its highlighted row into view, and a
// pick refocuses the field, which walks React's IE input-event polyfill.
(w as any).HTMLElement.prototype.scrollIntoView ??= function () {};
(w as any).HTMLElement.prototype.attachEvent ??= function () {};
(w as any).HTMLElement.prototype.detachEvent ??= function () {};

const CONV_ID = "jx70000000000000000000000enterpk"; // 32 chars => isConvexId
let dispatched: string[] = [];

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  dispatched = [];
  (useInboxStore.getState() as any)._setDispatch(async (action: string) => { dispatched.push(action); return undefined; });
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_enter_pick", name: "Tester" } as any } as any);
});

const field = (c: HTMLElement) => c.querySelector("[data-composer-field]") as any;
const reactProps = (el: any) => el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!];

// Types the text the way a keystroke does (the field's onChange, which opens
// the picker), then presses Enter through the field's own key handler: a
// dispatched keydown trips React's IE input polyfill under jsdom.
async function typeThenEnter(text: string): Promise<{ sent: string[]; box: string; pickerWasOpen: boolean }> {
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" isConversationLive
          skills={[{ name: "commit", description: "Commit the work" } as any, { name: "compact", description: "Compact the context" } as any]}
          filePaths={["src/app.ts"]} />
      </ConvexProvider>,
    );
  });
  await act(async () => {
    const ta = field(container);
    ta.value = text;
    ta.selectionStart = ta.selectionEnd = text.length;
    reactProps(ta).onChange({ target: ta, currentTarget: ta, nativeEvent: { isComposing: false } });
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const pickerWasOpen = !!w.document.body.querySelector(".fixed.z-\\[10050\\]");
  await act(async () => {
    const ta = field(container);
    reactProps(ta).onKeyDown({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const box = field(container)?.value ?? "";
  await act(async () => { root.unmount(); });
  container.remove();
  const sent = [...(useInboxStore.getState().pendingMessages[CONV_ID] ?? []).map((m: any) => m.content ?? String(m)), ...dispatched.filter((a) => /send|queue/i.test(a))];
  return { sent, box, pickerWasOpen };
}

test("Enter on a fully typed /command sends it instead of adding a space", async () => {
  const r = await typeThenEnter("/commit");
  expect(r.pickerWasOpen).toBe(true);
  expect(r.box).not.toBe("/commit ");
  expect(r.sent.length).toBeGreaterThan(0);
});

test("Enter on a fully typed @file sends it instead of adding a space", async () => {
  const r = await typeThenEnter("look at @src/app.ts");
  expect(r.pickerWasOpen).toBe(true);
  expect(r.box).not.toBe("look at @src/app.ts ");
  expect(r.sent.length).toBeGreaterThan(0);
});

test("Enter on a partial /command still completes it and sends nothing", async () => {
  const r = await typeThenEnter("/comm");
  expect(r.pickerWasOpen).toBe(true);
  expect(r.box).toBe("/commit ");
  expect(r.sent).toEqual([]);
});

test("with no picker open, Enter sends (the harness can see a send)", async () => {
  const r = await typeThenEnter("ship it");
  expect(r.pickerWasOpen).toBe(false);
  expect(r.sent.length).toBeGreaterThan(0);
});
