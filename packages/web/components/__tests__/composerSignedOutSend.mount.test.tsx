import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

const toasts: string[] = [];
mock.module("sonner", () => {
  const noop = () => 1;
  const record = (title: string) => { toasts.push(String(title)); return 1; };
  return { toast: Object.assign(record, { error: record, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
// See composerGateSendBatch.mount.test.tsx: entering from ChatMessage closes a module cycle.
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { AUTH_JWT_STORAGE_KEY } from "../../lib/localAuth";

// ct-112959: a window with no account (no user row, no stored token) refuses a
// send before the composer empties or a bubble is painted: the words stay in
// the box and the person is asked to sign in. Nothing is reported as an error.
// Run: bun test components/__tests__/composerSignedOutSend.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV_ID = "jx70000000000000000000000signout"; // 32 chars => isConvexId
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
  toasts.length = 0;
  localStorage.removeItem(AUTH_JWT_STORAGE_KEY);
  (useInboxStore.getState() as any)._setDispatch(async (action: string) => { dispatched.push(action); return undefined; });
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: null } as any);
});

async function pressEnter(text: string): Promise<string | undefined> {
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  const populate: { current: ((text: string) => void) | null } = { current: null };
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={CONV_ID} status="active" agentType="claude_code" isConversationLive onPopulateInput={populate as any} />
      </ConvexProvider>,
    );
  });
  await act(async () => { populate.current!(text); });
  await act(async () => {
    const ta = container.querySelector("[data-composer-field]") as any;
    const props = ta[Object.keys(ta).find((k) => k.startsWith("__reactProps$"))!];
    props.onKeyDown({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const left = (container.querySelector("[data-composer-field]") as any)?.value;
  await act(async () => { root.unmount(); });
  container.remove();
  return left;
}

test("signed out: nothing is sent, the text stays, and the person is asked to sign in", async () => {
  const left = await pressEnter("hello from a signed-out window");
  expect(left).toBe("hello from a signed-out window");
  expect(useInboxStore.getState().pendingMessages[CONV_ID] ?? []).toEqual([]);
  expect(dispatched.filter((a) => /send/i.test(a))).toEqual([]);
  expect(toasts).toContain("Sign in to send");
});

test("signed in: the same press sends", async () => {
  useInboxStore.setState({ currentUser: { _id: "user_signed_in", name: "Tester" } as any } as any);
  const left = await pressEnter("hello from a signed-in window");
  expect(left).toBe("");
  expect((useInboxStore.getState().pendingMessages[CONV_ID] ?? []).map((m: any) => m.content)).toEqual(["hello from a signed-in window"]);
  expect(toasts).not.toContain("Sign in to send");
});
