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
import { messageLink } from "../../lib/conversationFormat";
import { shareOrigin } from "../../lib/utils";
import { parseSessionMessageRef } from "@codecast/shared/entities";

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// Pointing one session at another (ct-112374). A person copies a message's
// link ("Copy link to this message") or a session's address and pastes it into
// another session's composer. The app knows what that link names, so the
// composer holds the short reference an agent and `cast read` understand
// (`jx70md3` for a session, `jx70md3:<line>` or `jx70md3#<message id>` for one
// message), never the raw URL. Any other paste is left to the browser.
// Run: bun test components/__tests__/composerPasteReference.mount.test.tsx

// The composer's own session: a fresh one per paste, so no draft carries over.
let hereSeq = 0;
const nextHereId = () => `jx700000000000000000000pastehr${hereSeq++}`.padEnd(32, "0").slice(0, 32);
const OTHER_ID = "jx70md300000000000000000000other"; // the session being pointed at
const OTHER_SHORT = OTHER_ID.slice(0, 7); // "jx70md3"
const MESSAGE_ID = "jd70000000000000000000000msgpick"; // a message in OTHER_ID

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
    sessions: {},
    conversations: {
      [OTHER_ID]: { _id: OTHER_ID, title: "The other session", is_own: true, message_count: 3 },
    },
    messages: {
      [OTHER_ID]: [
        { _id: "jd70000000000000000000000msgone1", role: "user", content: "first", timestamp: 1 },
        { _id: "jd70000000000000000000000msgtwo2", role: "assistant", content: "second", timestamp: 2 },
        { _id: MESSAGE_ID, role: "assistant", content: "the one", timestamp: 3 },
      ],
    },
    pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null,
    currentUser: { _id: "user_paste_test", name: "Tester" } as any,
  } as any);
});

/** Pastes `text` into an empty composer the way a browser does: the composer's
 *  paste handler runs first, and unless it prevents the default the browser
 *  inserts the clipboard text at the caret. Returns what the composer holds. */
async function pasteIntoComposer(text: string): Promise<string> {
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={nextHereId()} status="active" agentType="claude_code" agentStatus="idle" />
      </ConvexProvider>,
    );
  });
  const ta = container.querySelector("[data-composer-field]") as HTMLTextAreaElement;
  const props = (ta as any)[Object.keys(ta).find((k) => k.startsWith("__reactProps$"))!];
  let prevented = false;
  await act(async () => {
    props.onPaste({
      clipboardData: {
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null, getAsString: (cb: (s: string) => void) => cb(text) }],
        types: ["text/plain"],
        files: [],
        getData: (type: string) => (type === "text/plain" || type === "text" ? text : ""),
      },
      preventDefault() { prevented = true; },
      stopPropagation() {},
      nativeEvent: {},
      currentTarget: ta,
      target: ta,
    });
  });
  if (!prevented) {
    // The browser's own paste: the raw clipboard text lands in the box.
    await act(async () => {
      const next = ta.value.slice(0, ta.selectionStart ?? ta.value.length) + text + ta.value.slice(ta.selectionEnd ?? ta.value.length);
      ta.value = next;
      props.onChange({ target: ta, currentTarget: ta });
    });
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const held = ta.value;
  await act(async () => { root.unmount(); });
  container.remove();
  return held;
}

test("a pasted message link becomes the short reference to that message", async () => {
  const link = messageLink(OTHER_ID, MESSAGE_ID);
  expect(link).toContain(`/conversation/${OTHER_ID}#msg-${MESSAGE_ID}`);
  const held = (await pasteIntoComposer(link)).trim();
  expect(held).not.toContain("/conversation/");
  const ref = parseSessionMessageRef(held);
  expect(ref).not.toBeNull();
  // Either `jx70md3:3` (the line `cast read` prints) or `jx70md3#<message id>`.
  if (ref!.kind === "line") expect(held.startsWith(`${OTHER_SHORT}:`)).toBe(true);
  else expect(ref).toEqual({ kind: "message", id: MESSAGE_ID });
});

test("a pasted session link becomes the session's short id", async () => {
  const held = (await pasteIntoComposer(`${shareOrigin()}/conversation/${OTHER_ID}`)).trim();
  expect(held).toBe(OTHER_SHORT);
});

test("pasting ordinary text is left to the browser", async () => {
  expect(await pasteIntoComposer("just some words")).toBe("just some words");
});
