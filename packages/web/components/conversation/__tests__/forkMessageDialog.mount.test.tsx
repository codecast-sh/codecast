import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

const toasts: string[] = [];
const record = (kind: string) => (msg: any) => { toasts.push(`${kind}:${String(msg)}`); return 1; };
mock.module("sonner", () => ({
  toast: Object.assign(record("toast"), { error: record("error"), info: record("info"), success: record("success"), warning: record("warning"), dismiss: () => {}, loading: record("loading"), custom: record("custom"), promise: (p: any) => p }),
  Toaster: () => null,
}));

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../../store/inboxStore";
import { pendingImageUploads } from "../../../lib/draftImages";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { resolveForkDialogTarget, type ForkDialogTarget } from "../../../hooks/useForkActions";

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const PARENT_ID = "jx70000000000000000000000parent0";
const FORK_REAL_ID = "jx70000000000000000000000forkrea";
const FORK_STUB = "fork_stub_dialog";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (ms = 20) => { await act(async () => { await tick(ms); }); };
const flushUntil = async (ready: () => boolean, budgetMs = 3_000) => {
  const deadline = Date.now() + budgetMs;
  while (!ready() && Date.now() < deadline) await flush(20);
  return ready();
};

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => "https://upload.test/storage";
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({
    onUpdate: () => () => {},
    localQueryResult: () => undefined,
    localQueryLogs: () => undefined,
    journal: () => undefined,
  });
  return client;
}

function setNativeValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  const props = propsKey ? (el as any)[propsKey] : null;
  props?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

beforeEach(() => {
  pendingImageUploads.clear();
  toasts.length = 0;
  useInboxStore.setState({
    sessions: {},
    conversations: {},
    pendingMessages: {},
    drafts: {},
    pendingSessionCreates: {},
    currentSessionId: null,
    currentUser: { _id: "user_fork_dialog_test", name: "Tester" } as any,
  } as any);
});

test("resolveForkDialogTarget anchors user turns to the preceding assistant reply and prefills their prompt", () => {
  const timeline = [
    { type: "message", data: { _id: "m1", role: "user", message_uuid: "u1", content: "first prompt" } },
    { type: "message", data: { _id: "m2", role: "assistant", message_uuid: "a1", content: "first reply" } },
    { type: "message", data: { _id: "m3", role: "user", message_uuid: "u2", content: "second prompt" } },
    { type: "message", data: { _id: "m4", role: "assistant", message_uuid: "a2", content: "second reply" } },
  ];

  expect(resolveForkDialogTarget(timeline, "a2")).toEqual({
    messageUuid: "a2",
    anchorUuid: "a2",
    preview: "second reply",
  });

  expect(resolveForkDialogTarget(timeline, "u2")).toEqual({
    messageUuid: "u2",
    anchorUuid: "a1",
    initialDraft: "second prompt",
    preview: "first reply",
  });
});

test("submitting in ForkMessageDialog forks from the anchor, sends into the fork, and keeps the parent draft untouched", async () => {
  const calls: Array<{ action: string; args: any[] }> = [];
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return undefined; });
  useInboxStore.getState().setDraft(PARENT_ID, { draft_message: "parent draft stays intact" });

  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const client = fakeConvex();
  const forkedAnchors: string[] = [];
  let closed = 0;
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);

  const target: ForkDialogTarget = {
    messageUuid: "a2",
    anchorUuid: "a2",
    preview: "Here is the previous reply.",
  };

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <ForkMessageDialog
          parentConversationId={PARENT_ID}
          target={target}
          agentType="claude_code"
          onForkAtAnchor={async (anchor) => {
            forkedAnchors.push(anchor);
            let resolve!: (id: string) => void;
            const ready = new Promise<string>((r) => { resolve = r; });
            useInboxStore.getState().trackSessionCreate(FORK_STUB, ready);
            setTimeout(() => resolve(FORK_REAL_ID), 20);
            return FORK_STUB;
          }}
          onClose={() => { closed++; }}
        />
      </ConvexProvider>,
    ));

    const dialog = w.document.querySelector("[data-cc-fork-dialog]");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector("[data-cc-fork-preview]")?.textContent).toBe("Here is the previous reply.");

    const textarea = dialog!.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    await act(() => { setNativeValue(textarea, "Try a different direction"); });
    await flush();

    // Nothing has forked yet before submitting.
    expect(forkedAnchors).toEqual([]);

    await act(() => {
      textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushUntil(() => calls.some((c) => c.action === "sendMessage"));

    expect(forkedAnchors).toEqual(["a2"]);
    expect(closed).toBe(1);
    const sends = calls.filter((c) => c.action === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0].args[0]).toBe(FORK_REAL_ID);
    expect(sends[0].args[1]).toBe("Try a different direction");
    expect(useInboxStore.getState().drafts[PARENT_ID]?.draft_message).toBe("parent draft stays intact");
    expect(toasts.filter((t) => t.startsWith("error:"))).toEqual([]);
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
}, 30_000);

test("Escape closes ForkMessageDialog without creating a fork", async () => {
  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const client = fakeConvex();
  const forkedAnchors: string[] = [];
  let closed = 0;
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);

  const target: ForkDialogTarget = {
    messageUuid: "u2",
    anchorUuid: "a1",
    initialDraft: "edited user turn",
    preview: "first reply",
  };

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <ForkMessageDialog
          parentConversationId={PARENT_ID}
          target={target}
          agentType="claude_code"
          onForkAtAnchor={async (anchor) => { forkedAnchors.push(anchor); return FORK_STUB; }}
          onClose={() => { closed++; }}
        />
      </ConvexProvider>,
    ));

    const dialog = w.document.querySelector("[data-cc-fork-dialog]");
    const textarea = dialog!.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    expect(textarea.value).toBe("edited user turn");

    await act(() => {
      textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();

    expect(closed).toBe(1);
    expect(forkedAnchors).toEqual([]);
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
}, 30_000);
