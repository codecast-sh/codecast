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
import { recallSentMessage } from "../../lib/recallSentMessage";

// ct-107599: a sent message comes back into the composer to be corrected,
// from the message's own action or with ⌘↑ (Ctrl+↑) in an empty composer,
// and a draft already there survives it.
// Run: bun test components/__tests__/composerRecallSent.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx7000000000000000000000recallme"; // 32 chars => isConvexId
const SENT = "okay lets move more workflows into this ignore 8x runners";

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({
    sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, composerPrefill: null, draftsHydrated: true,
    userMessages: { [CONV_ID]: [{ _id: "m1", role: "user", content: SENT, timestamp: 1 }] },
    currentUser: { _id: "user_recall", name: "Tester" } as any,
  } as any);
});

async function mount() {
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" agentStatus="idle" />
      </ConvexProvider>,
    );
  });
  const field = () => container.querySelector("[data-composer-field]") as HTMLTextAreaElement;
  return { container, field, unmount: async () => { await act(async () => { root.unmount(); }); container.remove(); } };
}

// The textarea's own handlers, called as React would (see composerEscapeStops).
const props = (c: HTMLElement) => { const ta = c.querySelector("[data-composer-field]") as any; return ta[Object.keys(ta).find((k) => k.startsWith("__reactProps$"))!]; };
const key = (c: HTMLElement, init: { key: string; metaKey?: boolean; ctrlKey?: boolean }) => {
  const ta = c.querySelector("[data-composer-field]") as any;
  props(c).onKeyDown({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...init, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });
};
const type = (c: HTMLElement, value: string) => {
  const ta = c.querySelector("[data-composer-field]") as any;
  ta.value = value;
  props(c).onChange({ target: ta, currentTarget: ta, nativeEvent: {} });
};

test("⌘↑ in an empty composer brings back the last message sent, ready to change", async () => {
  const { container, field, unmount } = await mount();
  // Both modifiers: the chord is ⌘ on a Mac and Ctrl elsewhere.
  await act(async () => { key(container, { key: "ArrowUp", metaKey: true, ctrlKey: true }); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(field().value).toBe(SENT);
  await unmount();
});

test("a message brought back while a draft is in the composer keeps the draft", async () => {
  const { container, field, unmount } = await mount();
  await act(async () => { type(container, "half a thought"); });
  expect(field().value).toBe("half a thought");
  await act(async () => { recallSentMessage(CONV_ID, SENT, null); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(field().value).toBe(`half a thought\n\n${SENT}`);
  await unmount();
});
