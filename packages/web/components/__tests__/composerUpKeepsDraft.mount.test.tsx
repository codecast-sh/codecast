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

// ct-104098. A bare ↑ while writing a reply must not hand the keyboard to the
// transcript. With the caret at the start of a non-empty draft (Home, ⌘↑, or a
// click at the front), ↑ climbed into review mode: the transcript's last chunk
// became the review target and took focus, so the next c / n / e / Enter typed
// as part of the reply quoted that chunk and opened its note editor instead.
// An empty composer still climbs; that is the deliberate way into the transcript.
// Run: bun test components/__tests__/composerUpKeepsDraft.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

let run = 0;

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, reviewMessageId: null, reviewActiveBlock: 0, currentSessionId: null, currentUser: { _id: "user_up_test", name: "Tester" } as any } as any);
});

// The textarea's own key handler, called as React would (see composerEscapeStops).
const key = (ta: any, init: { key: string; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }) => {
  const props = ta[Object.keys(ta).find((k) => k.startsWith("__reactProps$"))!];
  props.onKeyDown({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...init, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false, key: init.key, altKey: !!init.altKey, metaKey: false, ctrlKey: false, shiftKey: false, code: "" }, currentTarget: ta, target: ta });
};

/** Mounts a composer holding `draft` beside one reviewable reply, puts the caret at 0, presses ↑. */
async function upAtStart(draft: string): Promise<string | null> {
  const convId = `jx70000000000000000000000upkey${run++}`.padEnd(32, "x");
  // One assistant reply the review walker can reach, the way the transcript mounts it.
  const reply = w.document.createElement("div");
  reply.id = "msg-reply1";
  reply.innerHTML = `<div class="cc-msg-review" data-review-message="reply1"><div class="cc-content"><p>First paragraph.</p><p>Second paragraph.</p></div></div>`;
  w.document.body.appendChild(reply);

  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={convId} status="active" agentType="claude_code" agentStatus="idle" initialDraft={draft || undefined} />
      </ConvexProvider>,
    );
  });
  const ta = container.querySelector("[data-composer-field]") as HTMLTextAreaElement;
  expect(ta.value).toBe(draft);
  ta.setSelectionRange(0, 0);
  await act(async () => { key(ta, { key: "ArrowUp" }); });
  const target = useInboxStore.getState().reviewMessageId;
  await act(async () => { root.unmount(); });
  container.remove();
  reply.remove();
  return target;
}

test("↑ at the start of a reply being written keeps the keyboard in the composer", async () => {
  expect(await upAtStart("I think the second approach is better because it keeps the")).toBeNull();
});

test("↑ in an empty composer still climbs into the transcript", async () => {
  expect(await upAtStart("")).toBe("reply1");
});
