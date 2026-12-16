import { dom, w, restoreGlobals } from "../__tests__/fixtures/composeDom";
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
import { parseSessionMessageRef } from "@codecast/shared/entities";

// The composer's @-mention reaches one message (ct-112374). Picking a session
// still inserts the session mention; the → key on a session row, or typing
// `@<short id>#`, narrows the list to that session's messages, and Enter or a
// click on one inserts its short reference, `<short id>#<message id>`.
// Run: bun test components/editor/mentionMessageNarrow.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// jsdom draws no layout: the picker keeps its selected row in view.
w.HTMLElement.prototype.scrollIntoView ??= () => {};

const ME = "user_narrow_viewer";
const HERE_ID = "jx70000000000000000000000narrowh"; // the composer's own session
const OTHER_ID = "jx70md300000000000000000000other"; // the session being pointed at
const SHORT = "jx70md3";
const OLD_ID = "jd70000000000000000000000msgone1";
const PICK_ID = "jd70000000000000000000000msgpick";

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const now = Date.now();
  useInboxStore.setState({
    sessions: {
      [OTHER_ID]: { _id: OTHER_ID, title: "The other session", short_id: SHORT, user_id: ME, workspace: `user:${ME}`, updated_at: now, message_count: 3 },
    },
    conversations: {},
    messages: {
      [OTHER_ID]: [
        { _id: OLD_ID, role: "user", content: "fix the login form", timestamp: now - 3000 },
        { _id: "tool-row-not-a-message", role: "assistant", content: "", timestamp: now - 2000 },
        { _id: PICK_ID, role: "assistant", content: "The race is in the token refresh", timestamp: now - 1000 },
      ],
    },
    pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null,
    currentUser: { _id: ME, name: "Viewer" } as any,
  } as any);
});

const reactProps = (el: any) => el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!];
const key = (k: string) => ({ key: k, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false } });
const rows = () => [...w.document.body.querySelectorAll("[data-index]")] as HTMLElement[];

async function mountComposer() {
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={HERE_ID} status="active" agentType="claude_code" agentStatus="idle" />
      </ConvexProvider>,
    );
  });
  const ta = container.querySelector("[data-composer-field]") as HTMLTextAreaElement;
  const type = async (text: string) => {
    await act(async () => {
      ta.value = text;
      ta.selectionStart = ta.selectionEnd = text.length;
      reactProps(ta).onChange({ target: ta, currentTarget: ta });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  };
  const press = async (k: string) => {
    await act(async () => { reactProps(ta).onKeyDown({ ...key(k), currentTarget: ta, target: ta }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  };
  const done = async () => { await act(async () => { root.unmount(); }); container.remove(); };
  return { ta, type, press, done };
}

test("picking a session with no further choice inserts the session mention as before", async () => {
  const c = await mountComposer();
  await c.type(`see @${SHORT}`);
  expect(rows().some((r) => r.textContent?.includes("The other session"))).toBe(true);
  await c.press("Enter");
  expect(c.ta.value).toBe(`see @[The other session ${SHORT}] `);
  await c.done();
});

test("→ on a session row narrows to its messages, and Enter inserts that message's reference", async () => {
  const c = await mountComposer();
  await c.type(`see @${SHORT}`);
  await c.press("ArrowRight");
  expect(c.ta.value).toBe(`see @${SHORT}#`);
  // Newest first, only messages with text.
  const listed = rows().map((r) => r.getAttribute("data-mention-id"));
  expect(listed).toEqual([PICK_ID, OLD_ID]);

  await c.type(`see @${SHORT}#token`);
  expect(rows().map((r) => r.getAttribute("data-mention-id"))).toEqual([PICK_ID]);
  await c.press("Enter");
  expect(c.ta.value).toBe(`see ${SHORT}#${PICK_ID} `);
  expect(parseSessionMessageRef(c.ta.value.slice(4))).toEqual({ kind: "message", id: PICK_ID });
  expect(rows().length).toBe(0);
  await c.done();
});

test("typing `@<short id>#` narrows too, and a click on a row commits it", async () => {
  const c = await mountComposer();
  await c.type(`@${SHORT}#`);
  const row = rows().find((r) => r.getAttribute("data-mention-id") === OLD_ID)!;
  expect(row).toBeTruthy();
  await act(async () => { reactProps(row).onMouseDown({ preventDefault() {} }); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(c.ta.value).toBe(`${SHORT}#${OLD_ID} `);
  await c.done();
});
