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
import { beginLocalFork } from "../../../store/beginLocalFork";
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
const STORAGE_ID = "kg2forkdialogimg";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (ms = 20) => { await act(async () => { await tick(ms); }); };
const flushUntil = async (ready: () => boolean, budgetMs = 5_000) => {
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
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input?.url;
    if (url === "https://upload.test/storage") return { ok: true, status: 200, json: async () => ({ storageId: STORAGE_ID }) } as any;
    return realFetch(input, init);
  }) as any;
  return { client, restore: () => { globalThis.fetch = realFetch; } };
}

function setNativeValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  const props = propsKey ? (el as any)[propsKey] : null;
  props?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

function pasteImage(el: HTMLTextAreaElement, file: File) {
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  const props = propsKey ? (el as any)[propsKey] : null;
  props?.onPaste?.({
    preventDefault: () => {},
    clipboardData: {
      items: [{ type: file.type, kind: "file", getAsFile: () => file }],
    },
  });
}

function seedParentConversation() {
  return {
    _id: PARENT_ID,
    title: "Parent thread",
    agent_type: "claude_code",
    project_path: "/tmp/p",
    messages: [
      { _id: "m1", message_uuid: "u1", role: "user", content: "hi", timestamp: 1 },
      { _id: "m2", message_uuid: "a2", role: "assistant", content: "Here is the previous reply.", timestamp: 2 },
    ],
  };
}

beforeEach(() => {
  pendingImageUploads.clear();
  toasts.length = 0;
  useInboxStore.setState({
    sessions: {
      [PARENT_ID]: { _id: PARENT_ID, session_id: "sess-parent", title: "Parent thread", updated_at: Date.now(), agent_type: "claude_code", message_count: 2, is_idle: true, has_pending: false },
    },
    conversations: {},
    messages: {},
    pendingMessages: {},
    drafts: {},
    pendingSessionCreates: {},
    optimisticForkChildren: [],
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
  const { client, restore } = fakeConvex();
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
    restore();
  }
}, 30_000);

test("Escape closes ForkMessageDialog without creating a fork", async () => {
  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const { client, restore } = fakeConvex();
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
    restore();
  }
}, 30_000);

test("Escape in ForkMessageDialog collapses the rich editor first, then closes the dialog on the next press", async () => {
  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const { client, restore } = fakeConvex();
  let closed = 0;
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <ForkMessageDialog
          parentConversationId={PARENT_ID}
          target={{ messageUuid: "a2", anchorUuid: "a2", preview: "Here is the previous reply." }}
          agentType="claude_code"
          onForkAtAnchor={async () => FORK_STUB}
          onClose={() => { closed++; }}
        />
      </ConvexProvider>,
    ));

    const dialog = w.document.querySelector("[data-cc-fork-dialog]")!;
    const textarea = dialog.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    await act(() => { setNativeValue(textarea, "line one\nline two"); });
    await flush();

    // Open the rich editor via Mod+Shift+E.
    await act(() => {
      textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "e", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    const mounted = await flushUntil(() => !!dialog.querySelector('[contenteditable="true"]'));
    expect(mounted).toBe(true);

    // First Escape collapses the rich editor without closing the dialog.
    const editable = dialog.querySelector('[contenteditable="true"]') as HTMLElement;
    await act(() => {
      editable.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(dialog.querySelector('[contenteditable="true"]')).toBeNull();
    expect(dialog.querySelector("textarea[data-chat-input]")).not.toBeNull();
    expect(closed).toBe(0);

    // Second Escape closes the dialog.
    const back = dialog.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    await act(() => {
      back.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(closed).toBe(1);
  } finally {
    await act(() => root.unmount());
    container.remove();
    restore();
  }
}, 30_000);

test("refused fork from ForkMessageDialog restores text and attachments into the draft with one error toast", async () => {
  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const { client, restore } = fakeConvex();
  const parent = seedParentConversation();
  const prevConvCommand = useInboxStore.getState().convCommand;
  useInboxStore.setState({
    convCommand: (() => Promise.reject(new Error("Fork point message not found"))) as any,
  } as any);

  let closed = 0;
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <ForkMessageDialog
          parentConversationId={PARENT_ID}
          target={{ messageUuid: "a2", anchorUuid: "a2", preview: "Here is the previous reply." }}
          agentType="claude_code"
          onForkAtAnchor={async (anchor) => {
            const fork = beginLocalFork(parent, anchor, {
              currentUser: useInboxStore.getState().currentUser,
              hasMoreAbove: false,
              onError: (msg) => { toasts.push(`error:${msg}`); },
            });
            return fork?.conversationId ?? null;
          }}
          onClose={() => { closed++; }}
        />
      </ConvexProvider>,
    ));

    const dialog = w.document.querySelector("[data-cc-fork-dialog]")!;
    const textarea = dialog.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    await act(() => { pasteImage(textarea, new File([new Uint8Array(32)], "shot.png", { type: "image/png" })); });
    await flushUntil(() => !pendingImageUploads.size);
    await act(() => { setNativeValue(textarea, textarea.value + "keep these words"); });
    await flush();

    await act(() => {
      textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const recovered = await flushUntil(() => !!useInboxStore.getState().drafts[PARENT_ID]?.draft_message);
    expect(recovered).toBe(true);

    const s = useInboxStore.getState();
    expect(closed).toBe(1);
    expect(s.currentSessionId).toBe(PARENT_ID);
    expect(s.drafts[PARENT_ID]?.draft_message).toContain("keep these words");
    expect(s.drafts[PARENT_ID]?.draft_image_storage_ids).toHaveLength(1);
    expect(s.drafts[PARENT_ID]?.draft_image_storage_ids?.[0]?.storageId).toBe(STORAGE_ID);
    expect(toasts.filter((t) => t.startsWith("error:"))).toEqual(["error:Fork point message not found"]);
  } finally {
    useInboxStore.setState({ convCommand: prevConvCommand } as any);
    await act(() => root.unmount());
    container.remove();
    restore();
  }
}, 30_000);

test("refused fork from ForkMessageDialog preserves an existing parent draft and restores into the fork draft key", async () => {
  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const { client, restore } = fakeConvex();
  const parent = seedParentConversation();
  useInboxStore.getState().setDraft(PARENT_ID, { draft_message: "existing parent draft" });
  const prevConvCommand = useInboxStore.getState().convCommand;
  useInboxStore.setState({
    convCommand: (() => Promise.reject(new Error("Access denied"))) as any,
  } as any);

  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);
  const forkDraftKey = `fork:${PARENT_ID}:a2`;

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <ForkMessageDialog
          parentConversationId={PARENT_ID}
          target={{ messageUuid: "a2", anchorUuid: "a2", preview: "Here is the previous reply." }}
          agentType="claude_code"
          onForkAtAnchor={async (anchor) => {
            const fork = beginLocalFork(parent, anchor, {
              currentUser: useInboxStore.getState().currentUser,
              hasMoreAbove: false,
              onError: (msg) => { toasts.push(`error:${msg}`); },
            });
            return fork?.conversationId ?? null;
          }}
          onClose={() => {}}
        />
      </ConvexProvider>,
    ));

    const dialog = w.document.querySelector("[data-cc-fork-dialog]")!;
    const textarea = dialog.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    await act(() => { setNativeValue(textarea, "my fork thought"); });
    await flush();

    await act(() => {
      textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const recovered = await flushUntil(() => !!useInboxStore.getState().drafts[forkDraftKey]?.draft_message);
    expect(recovered).toBe(true);

    const s = useInboxStore.getState();
    expect(s.drafts[PARENT_ID]?.draft_message).toBe("existing parent draft");
    expect(s.drafts[forkDraftKey]?.draft_message).toBe("my fork thought");
    expect(toasts.filter((t) => t.startsWith("error:"))).toEqual(["error:Access denied"]);
  } finally {
    useInboxStore.setState({ convCommand: prevConvCommand } as any);
    await act(() => root.unmount());
    container.remove();
    restore();
  }
}, 30_000);

test("refused fork-and-send from the bottom composer restores text and attachments into the parent draft", async () => {
  const { MessageInput } = await import("../../MessageInput");
  const { client, restore } = fakeConvex();
  const parent = seedParentConversation();
  const prevConvCommand = useInboxStore.getState().convCommand;
  useInboxStore.setState({
    convCommand: (() => Promise.reject(new Error("Fork point message not found"))) as any,
  } as any);

  const dropFilesRef: { current: ((files: File[]) => void) | null } = { current: null };
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <MessageInput
          conversationId={PARENT_ID}
          status="active"
          agentType="claude_code"
          agentStatus={"idle" as any}
          isSessionReady
          onDropFiles={dropFilesRef as any}
          onForkTail={async () => {
            const fork = beginLocalFork(parent, "a2", {
              currentUser: useInboxStore.getState().currentUser,
              hasMoreAbove: false,
              onError: (msg) => { toasts.push(`error:${msg}`); },
            });
            return fork?.conversationId ?? null;
          }}
        />
      </ConvexProvider>,
    ));

    const textarea = container.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    await act(() => { dropFilesRef.current!([new File([new Uint8Array(32)], "shot.png", { type: "image/png" })]); });
    await flushUntil(() => !pendingImageUploads.size);
    await act(() => { setNativeValue(textarea, textarea.value + "branch from bottom"); });
    await flush();

    await act(() => {
      (container.querySelector('button[aria-label="Fork and send"]') as HTMLButtonElement).click();
    });
    const recovered = await flushUntil(() => !!useInboxStore.getState().drafts[PARENT_ID]?.draft_message);
    expect(recovered).toBe(true);

    const s = useInboxStore.getState();
    expect(s.drafts[PARENT_ID]?.draft_message).toContain("branch from bottom");
    expect(s.drafts[PARENT_ID]?.draft_image_storage_ids).toHaveLength(1);
    expect(s.drafts[PARENT_ID]?.draft_image_storage_ids?.[0]?.storageId).toBe(STORAGE_ID);
    expect(toasts.filter((t) => t.startsWith("error:"))).toEqual(["error:Fork point message not found"]);
  } finally {
    useInboxStore.setState({ convCommand: prevConvCommand } as any);
    await act(() => root.unmount());
    container.remove();
    restore();
  }
}, 30_000);

test("opening an attached picture preview removes the dialog transform so the lightbox lays out against the window", async () => {
  const { ForkMessageDialog } = await import("../ForkMessageDialog");
  const { client, restore } = fakeConvex();
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root: Root = createRoot(container);

  try {
    await act(() => root.render(
      <ConvexProvider client={client}>
        <ForkMessageDialog
          parentConversationId={PARENT_ID}
          target={{ messageUuid: "a2", anchorUuid: "a2", preview: "Here is the previous reply." }}
          agentType="claude_code"
          onForkAtAnchor={async () => FORK_STUB}
          onClose={() => {}}
        />
      </ConvexProvider>,
    ));

    const dialog = w.document.querySelector("[data-cc-fork-dialog]") as HTMLElement;
    const textarea = dialog.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement;
    await act(() => { pasteImage(textarea, new File([new Uint8Array(32)], "shot.png", { type: "image/png" })); });
    await flushUntil(() => !!dialog.querySelector('img[alt="Pasted"]'));

    // Click the thumbnail to open the lightbox.
    const thumb = dialog.querySelector('img[alt="Pasted"]')!.parentElement!.parentElement as HTMLElement;
    await act(() => { thumb.click(); });
    await flush();

    expect(dialog.style.transform).toBe("none");
    expect(dialog.querySelector("[data-cc-fork-preview]")).toBeNull();
    expect(dialog.querySelector("[data-cc-lightbox]")).not.toBeNull();

    // Dismissing the lightbox restores the centered dialog and its preview.
    const backdrop = dialog.querySelector("[data-cc-lightbox] > div") as HTMLElement;
    await act(() => { backdrop.click(); });
    await flush();
    expect(dialog.style.transform).toBe("");
    expect(dialog.querySelector("[data-cc-fork-preview]")).not.toBeNull();
    expect(dialog.querySelector("[data-cc-lightbox]")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    restore();
  }
}, 30_000);
