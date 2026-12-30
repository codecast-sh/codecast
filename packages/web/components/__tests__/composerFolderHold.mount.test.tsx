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
// Same entry as composerGateSendBatch: closes the ChatMessage markdown cycle on a lazy read.
import "../chat/ChatMessage";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// A new session with no folder can't be created (ensureSessionCreated refuses
// a pathless stub), so its composer holds Send: nothing is sent, the text
// stays in the box, and send is disabled until a folder is picked. Before
// this, Enter painted the prompt as sent, emptied the box, and the refusal
// came back as a corner toast while the session sat in the inbox forever
// with no messages (a user, 2026-11-29).
// Run: bun test components/__tests__/composerFolderHold.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, reviewComments: {}, currentSessionId: null, currentUser: { _id: "user_folder_test", name: "Tester" } as any } as any);
});

let run = 0;
async function submitNewSession(row: Record<string, unknown>) {
  const stubId = `stubfolder${++run}abcdefghij`; // not a Convex id: a session not created yet
  useInboxStore.setState({ sessions: { [stubId]: { _id: stubId, agent_type: "claude_code", message_count: 0, ...row } } } as any);
  const text = "audit the directories on my computer";
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={stubId} status="active" agentType="claude_code" initialDraft={text} />
      </ConvexProvider>,
    );
  });
  const sendButton = container.querySelector('button[type="submit"]') as HTMLButtonElement | null;
  // A held Send still takes the press (so the composer can say why); it reads as disabled.
  const sendDisabled = sendButton ? sendButton.getAttribute("aria-disabled") === "true" : null;
  const form = container.querySelector("form")!;
  await act(async () => { form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); });
  const left = container.querySelector("textarea")?.value ?? null;
  const pending = (useInboxStore.getState().pendingMessages[stubId] ?? []).length;
  await act(async () => { root.unmount(); });
  container.remove();
  return { text, sendDisabled, left, pending };
}

test("a new session with no folder holds the send: nothing sent, text kept, send disabled", async () => {
  const r = await submitNewSession({});
  expect(r.pending).toBe(0);
  expect(r.left).toBe(r.text);
  expect(r.sendDisabled).toBe(true);
});

test("once a folder is picked the same send goes out", async () => {
  const r = await submitNewSession({ project_path: "/Users/someone/code/kb" });
  expect(r.sendDisabled).toBe(false);
  expect(r.pending).toBe(1);
  expect(r.left).toBe("");
});

test("the hosted assistant needs no folder", async () => {
  const r = await submitNewSession({ agent_type: "codecast" });
  expect(r.sendDisabled).toBe(false);
});

// ct-115792: held is not silent. Pressing Enter with no folder picked must say
// why at the composer itself, in text a person sees (not only the Send
// button's tooltip): a recording showed Enter pressed five times with nothing
// on screen, and the person left without a session. Presses repeat here, as
// people do; the notice is counted against the text the composer drew before.
test("Enter with no folder shows why it did not send, at the composer", async () => {
  const stubId = `stubfolder${++run}abcdefghij`;
  useInboxStore.setState({ sessions: { [stubId]: { _id: stubId, agent_type: "claude_code", message_count: 0 } } } as any);
  const text = "audit the directories on my computer";
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={stubId} status="active" agentType="claude_code" initialDraft={text} />
      </ConvexProvider>,
    );
  });
  const folderMentions = () => (w.document.body.textContent ?? "").match(/folder/gi)?.length ?? 0;
  const before = folderMentions();
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      const ta = container.querySelector("[data-composer-field]") as any;
      const props = ta[Object.keys(ta).find((k) => k.startsWith("__reactProps$"))!];
      props.onKeyDown({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  }
  const after = folderMentions();
  const left = (container.querySelector("[data-composer-field]") as any)?.value;
  const pending = (useInboxStore.getState().pendingMessages[stubId] ?? []).length;
  await act(async () => { root.unmount(); });
  container.remove();
  expect(pending).toBe(0);
  expect(left).toBe(text);
  expect(after).toBeGreaterThan(before);
});

// ct-115792: five presses make one notice, a click on Send says the same, and
// once a folder is picked the notice goes and one Enter sends the whole draft.
test("held presses show one notice; a picked folder clears it and the draft goes once", async () => {
  const stubId = `stubfolder${++run}abcdefghij`;
  useInboxStore.setState({ sessions: { [stubId]: { _id: stubId, agent_type: "claude_code", message_count: 0 } } } as any);
  const text = "a long draft about auditing every directory on this computer";
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <MessageInput conversationId={stubId} status="active" agentType="claude_code" initialDraft={text} />
      </ConvexProvider>,
    );
  });
  const notices = () => container.querySelectorAll("[data-cc-send-held]").length;
  const pending = () => (useInboxStore.getState().pendingMessages[stubId] ?? []).length;
  const enter = async () => {
    await act(async () => {
      const ta = container.querySelector("[data-composer-field]") as any;
      const props = ta[Object.keys(ta).find((k) => k.startsWith("__reactProps$"))!];
      props.onKeyDown({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, nativeEvent: { isComposing: false }, currentTarget: ta, target: ta });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  };
  // A click on the held Send reaches the form and says why.
  const send = container.querySelector('button[type="submit"]') as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  await act(async () => { send.click(); });
  const afterClick = notices();
  for (let i = 0; i < 5; i++) await enter();
  const afterEnters = notices();
  const noticeText = container.querySelector("[data-cc-send-held]")?.textContent ?? "";
  const heldPending = pending();
  // Picking a folder lifts the hold: the notice goes, and Enter sends the draft once.
  await act(async () => { useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [stubId]: { ...s.sessions[stubId], project_path: "/Users/someone/code/kb" } } })); });
  const afterPick = notices();
  await enter();
  const sent = useInboxStore.getState().pendingMessages[stubId] ?? [];
  await act(async () => { root.unmount(); });
  container.remove();
  expect(afterClick).toBe(1);
  expect(afterEnters).toBe(1);
  expect(noticeText).toContain("Pick a folder first");
  expect(heldPending).toBe(0);
  expect(afterPick).toBe(0);
  expect(sent.length).toBe(1);
  expect((sent[0] as any).content).toBe(text);
});

// An agent its machine lacks would be refused after the words had left the box.
test("a new session whose machine lacks its agent holds the send and names both", async () => {
  const stubId = `stubfolder${++run}abcdefghij`;
  useInboxStore.setState({
    machineRoster: [{ device_id: "mini", label: "Mac Mini", platform: "darwin", online: true, agent_clis: ["claude"] }],
    sessions: { [stubId]: { _id: stubId, agent_type: "antigravity", message_count: 0, project_path: "/Users/someone/code/kb", target_device_id: "mini" } },
  } as any);
  const { MessageInput } = await import("../MessageInput");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<ConvexProvider client={fakeConvex()}><MessageInput conversationId={stubId} status="active" agentType="antigravity" initialDraft="read the logs" /></ConvexProvider>);
  });
  const press = () => act(async () => { container.querySelector("form")!.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); });
  const pending = () => (useInboxStore.getState().pendingMessages[stubId] ?? []).length;
  await press();
  const notice = container.querySelector("[data-cc-send-held]");
  const held = { text: notice?.textContent ?? "", buttons: notice?.querySelectorAll("button").length, pending: pending(), left: container.querySelector("textarea")?.value };
  await act(async () => { useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [stubId]: { ...s.sessions[stubId], agent_type: "claude_code" } } })); });
  await press();
  const sent = pending();
  await act(async () => { root.unmount(); });
  container.remove();
  useInboxStore.setState({ machineRoster: [] } as any);
  expect(held.text).toContain("Antigravity isn't installed on Mac Mini. Pick another agent or machine");
  expect(held).toMatchObject({ buttons: 0, pending: 0, left: "read the logs" });
  expect(sent).toBe(1);
});
