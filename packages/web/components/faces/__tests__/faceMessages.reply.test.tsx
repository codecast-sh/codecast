// THE CARD'S REPLY BOX HOLDS A REAL CONVERSATION (ct-102785). The chat card
// under a face is where people answer a teammate, and they go on answering
// there for minutes: so the box takes more than one line, keeps what was typed
// when the card closes (a press anywhere outside unmounts it), shares that
// draft with the full chat's composer for the same place, and says in words
// where the full chat is, not only with a small arrow icon.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const realChatSync = await import("../../../hooks/useChatSync");
mock.module("../../../hooks/useChatSync", () => ({ ...realChatSync, useChannelMessagesSync: () => ({}) }));
const openChat = mock((_path: string) => {});
mock.module("../../../hooks/useOpenDm", () => ({
  useOpenDm: () => () => {},
  useOpenChatPath: () => openChat,
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { FaceMessages } = await import("../FaceMessages");
const { useInboxStore } = await import("../../../store/inboxStore");
const { dmKeyFor } = await import("@codecast/shared/chat");
const { activeTeamIdOf } = await import("../../../lib/activeTeam");
const { chatDraftKey } = await import("../../../lib/chatDraftKey");

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const ME = "u-me";
const ANN = "u-ann";
const DM = "chatchannels:dm-ann";

function seed() {
  const now = Date.now();
  useInboxStore.setState({ currentUser: { _id: ME, name: "Me" }, chatReads: {} } as any);
  useInboxStore.setState({
    chatChannels: { [DM]: { _id: DM, kind: "dm", dm_key: dmKeyFor(activeTeamIdOf(useInboxStore.getState()) ?? "", [ME, ANN]) } },
    chatMessages: { a: { _id: "a", channel_id: DM, user_id: ANN, content: "can we talk about the release?", created_at: now - 2000 } },
  } as any);
}

async function mount() {
  host = dom.window.document.body.appendChild(dom.window.document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<FaceMessages memberId={ANN} name="Ann Lee" focus={false} onLeave={() => {}} />));
}

async function unmount() {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
}

/** The card's reply field, whatever element it is. */
const field = () => host!.querySelector<HTMLInputElement | HTMLTextAreaElement>(".fc-reply textarea, .fc-reply input, .fc-card-msgs textarea");

async function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const proto = el instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, text);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

test("the reply field takes more than one line: it is a textarea", async () => {
  seed();
  await mount();
  const el = field();
  expect(el).not.toBeNull();
  expect(el!.tagName).toBe("TEXTAREA");
});

test("unsent text survives the card closing and opening again", async () => {
  seed();
  await mount();
  const text = "half a thought about the release that I have not sent yet";
  await type(field()!, text);
  await unmount();
  await new Promise((r) => setTimeout(r, 600));
  await mount();
  expect(field()?.value).toBe(text);
});

test("the card opens on the full chat's draft for the same place (chatDraftKey)", async () => {
  seed();
  const text = "started this in the full chat";
  useInboxStore.getState().setDraft(chatDraftKey(DM), { draft_message: text });
  await mount();
  expect(field()?.value).toBe(text);
});

test("the full chat is offered in words on screen, not only as the arrow icon", async () => {
  seed();
  await mount();
  const labelled = Array.from(host!.querySelectorAll<HTMLElement>("button, a")).filter((b) => /chat/i.test(b.textContent ?? ""));
  expect(labelled.length).toBeGreaterThan(0);
  openChat.mockClear();
  await act(async () => labelled[0].click());
  expect(openChat).toHaveBeenCalled();
  expect(String(openChat.mock.calls[0]?.[0] ?? "")).toStartWith(`/chat/${DM}`);
});

async function key(el: HTMLTextAreaElement, init: { key: string; shiftKey?: boolean }) {
  await act(async () => {
    el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
  });
}

test("Enter sends and clears the kept draft; Shift+Enter keeps typing", async () => {
  seed();
  useInboxStore.getState().clearDraftFinal(chatDraftKey(DM));
  const sent: string[] = [];
  const realSend = useInboxStore.getState().sendChatMessage;
  useInboxStore.setState({ sendChatMessage: ((_c: string, text: string) => void sent.push(text)) as any } as any);
  try {
    await mount();
    const el = field() as HTMLTextAreaElement;
    await type(el, "line one");
    await key(el, { key: "Enter", shiftKey: true });
    expect(sent).toEqual([]);
    await key(el, { key: "Enter" });
    expect(sent).toEqual(["line one"]);
    expect(el.value).toBe("");
    await unmount();
    await mount();
    expect(field()?.value).toBe("");
    expect(useInboxStore.getState().getDraft(chatDraftKey(DM))?.draft_message ?? "").toBe("");
  } finally {
    useInboxStore.setState({ sendChatMessage: realSend } as any);
  }
});

test("opening the full chat writes the box's text to its draft first", async () => {
  seed();
  await mount();
  await type(field()!, "carry this over");
  const open = Array.from(host!.querySelectorAll<HTMLElement>(".fc-reply button")).find((b) => /chat/i.test(b.textContent ?? ""))!;
  await act(async () => open.click());
  expect(useInboxStore.getState().getDraft(chatDraftKey(DM))?.draft_message).toBe("carry this over");
});
