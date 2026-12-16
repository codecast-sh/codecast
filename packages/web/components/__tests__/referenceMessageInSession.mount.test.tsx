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
import { referenceMessageInSession } from "../../lib/conversationFormat";
import { parseSessionMessageRef } from "@codecast/shared/entities";
import type { PalettePick } from "../../lib/palettePick";

// A message's "Reference in a session…" action (ct-112374): the person picks a
// session in the palette, and that session opens with its composer focused and
// the message's short reference under the draft already there. No clipboard.
// Run: bun test components/__tests__/referenceMessageInSession.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const SOURCE_ID = "jx70md300000000000000000000other"; // the session the message is in
const SHORT = "jx70md3";
const MESSAGE_ID = "jd70000000000000000000000msgpick";
const TARGET_ID = "jx70000000000000000000000targeth"; // the session being told about it

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

let opened: PalettePick | null = null;

beforeEach(() => {
  opened = null;
  w.history.replaceState(null, "", "/inbox");
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({
    sessions: {},
    conversations: { [SOURCE_ID]: { _id: SOURCE_ID, title: "Source", short_id: SHORT, is_own: true } },
    pendingMessages: {}, reviewComments: {}, currentSessionId: null,
    drafts: { [TARGET_ID]: { draft_message: "Look at why this fails:" } },
    draftsHydrated: true,
    composerPrefill: null,
    currentUser: { _id: "user_ref_test", name: "Tester" } as any,
    openPalette: (opts: { pick?: PalettePick }) => { opened = opts.pick ?? null; },
  } as any);
});

test("picking a session puts the message's reference under its draft and focuses its composer", async () => {
  referenceMessageInSession(SOURCE_ID, MESSAGE_ID);
  expect(opened).not.toBeNull();
  expect(opened!.kinds).toEqual(["session"]);
  await act(async () => { opened!.onPick({ kind: "session", id: TARGET_ID, label: "Target" }, { query: "" }); });

  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={TARGET_ID} status="active" agentType="claude_code" agentStatus="idle" />
      </ConvexProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const ta = container.querySelector("[data-composer-field]") as HTMLTextAreaElement;
  expect(ta.value).toBe(`Look at why this fails:\n\n${SHORT}#${MESSAGE_ID}`);
  expect(parseSessionMessageRef(ta.value.split("\n\n")[1])).toEqual({ kind: "message", id: MESSAGE_ID });
  expect(w.document.activeElement).toBe(ta);
  expect(ta.selectionStart).toBe(ta.value.length);
  // Nothing went through the clipboard, and nothing was sent.
  expect(useInboxStore.getState().composerPrefill).toBeNull();
  await act(async () => { root.unmount(); });
  container.remove();
});
