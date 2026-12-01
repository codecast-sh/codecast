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
import { takeComposerText } from "../../lib/composerHandoff";

// ct-104129: New session takes the text out of a MOUNTED composer, not only
// the stored draft: words still inside the draft debounce move too, the box
// empties, and a remount does not bring them back.
// Run: bun test --isolate components/__tests__/composerHandoff.mount.test.tsx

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
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_handoff_test", name: "Tester" } as any } as any);
});

function type(container: HTMLElement, text: string) {
  const textarea = container.querySelector("textarea")!;
  const props = (textarea as any)[Object.keys(textarea).find((k) => k.startsWith("__reactProps"))!];
  for (const ch of text) {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, textarea.value + ch);
    props.onChange?.({ target: textarea, currentTarget: textarea, nativeEvent: new w.Event("input") });
  }
}

test("a mounted composer hands over its text and empties", async () => {
  const convId = "jx7000000000000000000000handoff1".padEnd(32, "x");
  const client = fakeConvex();
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  const render = () => root.render(
    <ConvexProvider client={client}>
      <MessageInput key={convId} conversationId={convId} status="active" agentType="claude_code" />
    </ConvexProvider>,
  );

  await act(async () => { render(); });
  await act(async () => { type(container, "this belongs in its own thread"); });

  let taken = "";
  await act(async () => { taken = takeComposerText(convId); });
  expect(taken).toBe("this belongs in its own thread");
  expect(container.querySelector("textarea")!.value).toBe("");
  // The debounced write was cancelled: nothing re-stores the text after it.
  await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
  expect(useInboxStore.getState().drafts[convId]?.draft_message ?? "").toBe("");

  await act(async () => { root.unmount(); });
  const again = createRoot(container);
  await act(async () => { again.render(
    <ConvexProvider client={client}>
      <MessageInput key={convId} conversationId={convId} status="active" agentType="claude_code" />
    </ConvexProvider>,
  ); });
  expect(container.querySelector("textarea")!.value).toBe("");
  // A blank box hands over nothing.
  expect(takeComposerText(convId)).toBe("");
  await act(async () => { again.unmount(); });
  container.remove();
});
