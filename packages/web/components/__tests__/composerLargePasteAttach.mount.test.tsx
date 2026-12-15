import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

const toasts: string[] = [];
const record = (kind: string) => (msg: any) => { toasts.push(`${kind}:${String(msg)}`); return 1; };
mock.module("sonner", () => ({
  toast: Object.assign(record("toast"), { error: record("error"), info: record("info"), success: record("success"), warning: record("warning"), dismiss: () => {}, loading: record("loading"), custom: record("custom"), promise: (p: any) => p }),
  Toaster: () => null,
}));
const STORAGE_ID = "kg2pastedtextupload";
const uploaded: File[] = [];
const realUpload = { ...(await import("../../lib/uploadBlob")) };
mock.module("../../lib/uploadBlob", () => ({ ...realUpload, uploadBlobToStorage: async (_c: unknown, blob: File) => { uploaded.push(blob); return STORAGE_ID; } }));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { parseFileTags } from "@codecast/shared/contracts";
import { LARGE_PASTE_CHARS } from "../../lib/largePaste";
import "../chat/ChatMessage";

// ct-111479, the session composer (acceptFiles): a file-sized paste becomes a
// .txt attachment chip with its size, the box keeps what was typed, and the
// send carries the typed words plus the file's tag, never the pasted body.
// The rich compose editor hands the same paste to the same path.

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
  toasts.length = 0;
  uploaded.length = 0;
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_paste_test", name: "Tester" } as any } as any);
});

const settle = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  (el as any)[propsKey!]?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

function pasteEvent(text: string) {
  const item = { kind: "string", type: "text/plain", getAsFile: () => null, getAsString: (cb: (s: string) => void) => cb(text) };
  const ev = new w.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: {
    items: Object.assign([item], { length: 1 }),
    files: Object.assign([], { length: 0, item: () => null }),
    types: ["text/plain"],
    getData: (t: string) => (t === "text/plain" || t === "text" ? text : ""),
  } });
  return ev;
}

const big = "2026-12-14T05:39:00.000Z INFO worker processed batch id=4821 rows=1000 took=12ms\n".repeat(5200).slice(0, 418_000);
let run = 0;

async function mountSessionComposer() {
  const convId = `jx70000000000000000000000attach${run++}`.padEnd(32, "x");
  const sent: string[] = [];
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={convId} status="active" agentType="claude_code" acceptFiles onGateSend={(content) => { sent.push(content); }} />
      </ConvexProvider>,
    );
  });
  const textarea = container.querySelector("textarea")!;
  const submit = () => act(async () => { container.querySelector("form")!.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); });
  const unmount = async () => { await act(async () => { root.unmount(); }); container.remove(); };
  return { container, textarea, sent, submit, unmount };
}

test("a 418k-character paste in the text box attaches a .txt chip and sends its path, not its body", async () => {
  const c = await mountSessionComposer();
  await act(async () => { typeInto(c.textarea, "why does this fail?"); });
  const ev = pasteEvent(big);
  await act(async () => { c.textarea.dispatchEvent(ev); });
  await settle(50);

  expect(ev.defaultPrevented).toBe(true);
  expect(c.textarea.value).toBe("why does this fail?");
  const chip = c.container.querySelector('[title="pasted-text.txt"], [title^="pasted-text"]')!;
  expect(chip).toBeTruthy();
  expect(chip.textContent).toContain("KB");
  expect(c.container.querySelector('button[aria-label^="Remove pasted-text"]')).toBeTruthy();
  expect(uploaded.length).toBe(1);
  expect(await uploaded[0].text()).toBe(big);

  await c.submit();
  await settle(50);
  expect(c.sent.length).toBe(1);
  expect(c.sent[0].length).toBeLessThan(500);
  expect(c.sent[0]).toContain("why does this fail?");
  expect(parseFileTags(c.sent[0]).map((t: any) => t.storageId)).toEqual([STORAGE_ID]);
  await c.unmount();
});

test("a 2,000-character paste still goes into the box as text", async () => {
  const c = await mountSessionComposer();
  const small = "x".repeat(2000);
  const ev = pasteEvent(small);
  await act(async () => { c.textarea.dispatchEvent(ev); });
  expect(ev.defaultPrevented).toBe(false);
  expect(uploaded.length).toBe(0);
  expect(c.container.querySelector('[title^="pasted-text"]')).toBeNull();
  await c.unmount();
});

test("text typed past the limit where it cannot be a file is held once with its size, then sends", async () => {
  const c = await mountSessionComposer();
  const long = "y".repeat(LARGE_PASTE_CHARS + 10);
  await act(async () => { typeInto(c.textarea, long); });
  await c.submit();
  await settle(50);
  expect(c.sent).toEqual([]);
  expect(toasts.some((t) => t.startsWith("warning:This message is 20k chars"))).toBe(true);
  await c.submit();
  await settle(50);
  expect(c.sent).toEqual([long]);
  await c.unmount();
});

test("the rich compose editor hands a file-sized paste to the host and inserts nothing", async () => {
  // jsdom lays nothing out; ProseMirror scrolls the selection into view on every edit.
  const rects = () => Object.assign([], { item: () => null });
  const rect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
  for (const proto of [w.Element.prototype, w.Range.prototype, w.Text.prototype] as any[]) {
    proto.getClientRects ??= rects;
    proto.getBoundingClientRect ??= rect;
  }
  (w as any).requestAnimationFrame ??= (cb: () => void) => setTimeout(cb, 0);
  const { ComposeEditor } = await import("../editor/ComposeEditor");
  const taken: string[] = [];
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  const ref = { current: null as any };
  await act(async () => {
    root.render(<ComposeEditor ref={ref} initialContent="keep me" onMentionQuery={() => {}} onSubmit={() => {}} onExit={() => {}} onLargeTextPaste={(t) => { taken.push(t); return true; }} />);
  });
  await settle(50);
  const pm = container.querySelector(".ProseMirror")!;
  expect(pm).toBeTruthy();
  const ev = pasteEvent(big);
  await act(async () => { pm.dispatchEvent(ev); });
  expect(taken).toEqual([big]);
  expect(ev.defaultPrevented).toBe(true);
  expect(ref.current.getMarkdown().trim()).toBe("keep me");

  // Below the limit the editor takes the paste itself.
  const ev2 = pasteEvent("short");
  await act(async () => { pm.dispatchEvent(ev2); });
  expect(taken.length).toBe(1);
  await act(async () => { root.unmount(); });
  container.remove();
});
