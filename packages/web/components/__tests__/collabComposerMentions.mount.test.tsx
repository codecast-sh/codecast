import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: noop, info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
// See composerGateSendBatch.mount.test.tsx: entering from ChatMessage closes a module cycle.
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// A teammate's composer on someone else's session (CollabComposer) completes
// @ mentions the way the owner's composer does: typing "@" opens the picker
// over the viewer's workspace, and Enter inserts the reference.
// Run: bun test components/__tests__/collabComposerMentions.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// jsdom draws no layout: the picker keeps its selected row in view.
w.HTMLElement.prototype.scrollIntoView ??= () => {};

const CONV_ID = "jx70000000000000000000000collabm"; // 32 chars => isConvexId
const ME = "user_collab_viewer";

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
    sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null,
    currentUser: { _id: ME, name: "Viewer" } as any,
    plans: { plan_1: { _id: "plan_1", title: "Ship the widget", short_id: "pl-7", status: "active", user_id: ME, workspace: `user:${ME}`, updated_at: Date.now() } } as any,
  } as any);
});

const reactProps = (el: any) => el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!];

test("@ in a teammate's composer opens the picker and Enter inserts the reference", async () => {
  const { CollabComposer } = await import("../CollabComposer");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <CollabComposer conversation={{ _id: CONV_ID, user: { name: "Owner" } } as any} onForkReply={() => {}} renderInput={() => null} />
      </ConvexProvider>,
    );
  });
  const ta = container.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
  expect(ta).toBeTruthy();

  await act(async () => {
    ta.value = "see @ship";
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    reactProps(ta).onChange({ target: ta, currentTarget: ta });
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

  const rows = [...w.document.body.querySelectorAll("[data-index]")].map((r: any) => r.textContent);
  expect(rows.some((t) => t.includes("Ship the widget"))).toBe(true);

  await act(async () => {
    reactProps(ta).onKeyDown({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });
  });
  expect(ta.value).toBe("see @[Ship the widget pl-7] ");
  expect(w.document.body.querySelectorAll("[data-index]").length).toBe(0);

  await act(async () => { root.unmount(); });
  container.remove();
});
