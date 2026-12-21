// A chat card must not land on someone mid-sentence, and closing one must not
// take their composer away (ct-115831).
//
// Run by hooks/useChatToasts.mount.test.ts in its own process: it replaces the
// store, the router and sonner with mock.module, which is process-wide.
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "zustand";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { withTeamRoster } from "../../../test-helpers/teamRoster";
import { realInboxStore, restoreInboxStoreAfterAll } from "../mockInboxStore";
import type { ChatToastData } from "../../../components/chat/ChatToast";

restoreInboxStoreAfterAll();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
// The window's timers answer through the global ones, so fake timers drive
// whichever a hold arms.
for (const name of ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const) {
  (dom.window as any)[name] = (...args: any[]) => (globalThis as any)[name](...args);
}
// jsdom has no isContentEditable; a browser does.
Object.defineProperty(dom.window.HTMLElement.prototype, "isContentEditable", {
  configurable: true,
  get(this: HTMLElement) {
    for (let el: HTMLElement | null = this; el; el = el.parentElement) {
      const v = el.getAttribute("contenteditable");
      if (v === "false") return false;
      if (v !== null) return true;
    }
    return false;
  },
});
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node,
  Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent,
  FocusEvent: dom.window.FocusEvent, InputEvent: dom.window.InputEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restore(); });
document.hasFocus = () => true;

const useInboxStore = create<any>(() => ({}));
mock.module("../../../store/inboxStore", () => ({
  ...realInboxStore,
  useInboxStore,
  useTrackedStore: () => useInboxStore(),
}));
mock.module("next/navigation", () => ({ useRouter: () => ({ push() {} }) }));
mock.module("../../../lib/sounds", () => ({ soundChatMessage() {} }));
type ToastElement = React.ReactElement<{ data: ChatToastData }>;
/** Every card the hook asked sonner to show, by the line it shows. */
const shown: string[] = [];
const toast: any = () => "plain";
toast.custom = (render: (id: string) => ToastElement) => { shown.push(render("t").props.data.messageId); return "t"; };
toast.dismiss = () => {};
mock.module("sonner", () => ({ toast }));
const { useChatToasts } = await import("../../../hooks/useChatToasts");
const { ChatToast } = await import("../../../components/chat/ChatToast");
const { markChatRailLive } = await import("../../../lib/chatLive");
const { holdChatFocus } = await import("../../../lib/chatFocus");
markChatRailLive();

const CHANNEL = "channel-team";
const before = { _id: "before", user_id: "dana", created_at: Date.now(), preview: "Earlier line" };
const railRow = { channel_id: CHANNEL, last_message: before, unread: 0, unread_mentions: 0, notify_level: "all", joined: true, sort_at: Date.now() };
const roster = withTeamRoster([
  { _id: "dana", name: "Dana", image: "https://a/dana.png" },
  { _id: "anchor", name: "Anchor", is_bot: true },
]);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  jest.useRealTimers();
  document.body.innerHTML = "";
});

async function mountHook(): Promise<void> {
  useInboxStore.setState({
    currentUser: { _id: "viewer" },
    chatRail: [railRow],
    chatMessages: {},
    chatChannels: { [CHANNEL]: { name: "team", kind: "channel" } },
    notifications: {},
    ...roster,
  });
  shown.length = 0;
  function Probe() { useChatToasts(); return null; }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  cleanups.push(async () => { await act(async () => root.unmount()); });
}

type Box = HTMLTextAreaElement | HTMLInputElement | HTMLElement;
function composer(kind: "textarea" | "input" | "contenteditable" = "textarea"): Box {
  const el = kind === "textarea" ? document.createElement("textarea")
    : kind === "input" ? Object.assign(document.createElement("input"), { type: "text" })
    : Object.assign(document.createElement("div"), { tabIndex: 0 });
  if (kind === "contenteditable") el.setAttribute("contenteditable", "true");
  el.setAttribute("placeholder", "Send a message...");
  document.body.append(el);
  el.focus();
  return el;
}
function setText(el: Box, text: string) {
  if ("value" in el) el.value = text; else el.textContent = text;
}
/** The person types, key by key, the way a browser reports it. */
function type(el: Box, text: string) {
  for (const ch of text) {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
    setText(el, ("value" in el ? el.value : el.textContent ?? "") + ch);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
  }
}
/** The person sends: Enter, and the composer empties. */
function send(el: Box) {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  setText(el, "");
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
  el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
}

/** A line lands in the room through the rail, with its row. */
async function railArrival(id: string, authorId: string, content: string) {
  const last = { _id: id, user_id: authorId, created_at: Date.now(), preview: content, author_kind: authorId === "anchor" ? "agent" : undefined };
  await act(async () => useInboxStore.setState({
    chatRail: [{ ...railRow, last_message: last, unread: 1 }],
    chatMessages: { ...useInboxStore.getState().chatMessages, [id]: { ...last, channel_id: CHANNEL, content } },
  }));
}
/** A line the server says is yours (a thread reply the rail never moved for). */
async function notifArrival(id: string, authorId: string, content: string) {
  const st = useInboxStore.getState();
  await act(async () => useInboxStore.setState({
    chatMessages: { ...st.chatMessages, [id]: { _id: id, user_id: authorId, channel_id: CHANNEL, content, thread_root_id: "root-1", created_at: Date.now() } },
    notifications: {
      ...st.notifications,
      [`n-${id}`]: { _id: `n-${id}`, type: "chat_reply", entity_id: CHANNEL, chat_message_id: id, actor_user_id: authorId, created_at: Date.now() + 1, read: false, message: `Dana replied: ${content}` },
    },
  }));
}
/** Let a release that waits a turn (to see where focus went) run. Real
 *  timers only: the idle case drives its own clock. */
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

const arrivals = [
  { door: "the room rail", from: "an agent", arrive: () => railArrival("a1", "anchor", "Build is green") },
  { door: "the room rail", from: "a teammate", arrive: () => railArrival("a1", "dana", "Lunch?") },
  { door: "a chat notification", from: "a teammate", arrive: () => notifArrival("a1", "dana", "Replying in your thread") },
];

for (const a of arrivals) {
  test(`held while composing: ${a.from}'s line through ${a.door} shows no card while the composer holds text`, async () => {
    await mountHook();
    const box = composer();
    type(box, "half a thou");
    await a.arrive();
    await tick();
    expect(shown).toEqual([]);
  });

  test(`released on send: ${a.from}'s line through ${a.door} shows once the draft is sent`, async () => {
    await mountHook();
    const box = composer();
    type(box, "half a thou");
    await a.arrive();
    expect(shown).toEqual([]);
    await act(async () => send(box));
    await tick();
    expect(shown).toEqual(["a1"]);
  });
}

for (const kind of ["input", "contenteditable"] as const) {
  test(`held while composing in a ${kind} too`, async () => {
    await mountHook();
    const box = composer(kind);
    type(box, "half a thou");
    await railArrival("a1", "anchor", "Build is green");
    await tick();
    expect(shown).toEqual([]);
  });
}

test("released when the draft is emptied by hand", async () => {
  await mountHook();
  const box = composer();
  type(box, "oops");
  await railArrival("a1", "anchor", "Build is green");
  expect(shown).toEqual([]);
  await act(async () => {
    for (let i = 0; i < 4; i++) {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
      setText(box, (box as HTMLTextAreaElement).value.slice(0, -1));
      box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    }
  });
  await tick();
  expect(shown).toEqual(["a1"]);
});

test("released when the composer loses focus", async () => {
  await mountHook();
  const box = composer();
  type(box, "half a thou");
  await railArrival("a1", "anchor", "Build is green");
  expect(shown).toEqual([]);
  await act(async () => box.blur());
  await tick();
  expect(shown).toEqual(["a1"]);
});

test("released after 30 s with no key pressed, and a key pressed restarts the wait", async () => {
  jest.useFakeTimers();
  await mountHook();
  const box = composer();
  type(box, "half a thou");
  await railArrival("a1", "anchor", "Build is green");
  await act(async () => { jest.advanceTimersByTime(20_000); });
  expect(shown).toEqual([]);
  await act(async () => type(box, "g"));
  await act(async () => { jest.advanceTimersByTime(20_000); });
  // 40 s since the line, 20 s since the last key: still writing.
  expect(shown).toEqual([]);
  await act(async () => { jest.advanceTimersByTime(11_000); });
  expect(shown).toEqual(["a1"]);
});

test("each held card appears once, however many times composing ends", async () => {
  await mountHook();
  const box = composer();
  type(box, "half a thou");
  await railArrival("a1", "anchor", "Build is green");
  await notifArrival("a2", "dana", "Replying in your thread");
  expect(shown).toEqual([]);
  await act(async () => send(box));
  await act(async () => box.blur());
  await act(async () => box.focus());
  await act(async () => box.blur());
  // The store moving again must not replay what was released.
  await act(async () => useInboxStore.setState({ chatRail: [{ ...railRow, last_message: { ...railRow.last_message, _id: "a1" }, unread: 2 }] }));
  await tick();
  expect([...shown].sort()).toEqual(["a1", "a2"]);
});

test("a held card is dropped when its room came on screen meanwhile", async () => {
  await mountHook();
  const box = composer();
  type(box, "half a thou");
  await railArrival("a1", "anchor", "Build is green");
  expect(shown).toEqual([]);
  cleanups.push(holdChatFocus({ channelId: CHANNEL }));
  await act(async () => send(box));
  await act(async () => box.blur());
  await tick();
  expect(shown).toEqual([]);
});

// A room on screen in a window the person has left is not being read: the
// tier gives its line a quiet card, and the hold must not take that away.
function windowUnfocused() {
  document.hasFocus = () => false;
  cleanups.push(() => { document.hasFocus = () => true; });
}

test("nobody composing, window unfocused: a line in the room on screen still shows a card", async () => {
  await mountHook();
  windowUnfocused();
  cleanups.push(holdChatFocus({ channelId: CHANNEL }));
  await railArrival("a1", "dana", "Lunch?");
  await tick();
  expect(shown).toEqual(["a1"]);
});

test("nobody composing, window unfocused: a chat notification for the thread on screen still shows a card", async () => {
  await mountHook();
  windowUnfocused();
  cleanups.push(holdChatFocus({ channelId: CHANNEL, threadRootId: "root-1" }));
  await notifArrival("a1", "dana", "Replying in your thread");
  await tick();
  expect(shown).toEqual(["a1"]);
});

test("a held card still shows when the room is on screen but the window lost focus", async () => {
  await mountHook();
  const box = composer();
  type(box, "half a thou");
  await railArrival("a1", "anchor", "Build is green");
  expect(shown).toEqual([]);
  cleanups.push(holdChatFocus({ channelId: CHANNEL }));
  windowUnfocused();
  await act(async () => box.blur());
  await tick();
  expect(shown).toEqual(["a1"]);
});

test("nobody composing: a focused but empty composer shows the card at once", async () => {
  await mountHook();
  composer();
  await railArrival("a1", "anchor", "Build is green");
  await tick();
  expect(shown).toEqual(["a1"]);
});

// ── the card's own buttons ────────────────────────────────────────────────

/** A press as a browser makes it: mousedown focuses the button unless the
 *  page prevents it, then the click. */
function press(button: HTMLElement) {
  const allowed = button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  if (allowed) button.focus();
  button.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
}

const card: ChatToastData = { messageId: "m1", channelId: CHANNEL, channelName: "team", authorName: "Anchor", authorIsAgent: true, preview: "Build is green", tier: "quiet" };
const buttons = [
  { label: "Close", find: "button[aria-label='Close']", called: (c: string[]) => expect(c).toEqual(["dismiss"]) },
  { label: "Mute", find: "button[title='Mute #team']", called: (c: string[]) => expect(c).toEqual([`mute:${CHANNEL}`]) },
  { label: "Snooze", find: "button[title='Snooze notifications for an hour']", called: (c: string[]) => expect(c).toEqual(["snooze:60"]) },
];

for (const b of buttons) test(`focus stays in the composer when the card's ${b.label} is clicked`, async () => {
  const box = composer() as HTMLTextAreaElement;
  type(box, "Hello world");
  box.setSelectionRange(5, 5);
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  cleanups.push(async () => { await act(async () => root.unmount()); });
  const calls: string[] = [];
  // Each button ends the card, as sonner does when the hook dismisses it.
  const gone = () => root.render(null);
  await act(async () => root.render(
    <ChatToast
      data={card}
      onOpen={() => calls.push("open")}
      onMuteChannel={(id) => { calls.push(`mute:${id}`); gone(); }}
      onSnooze={(m) => { calls.push(`snooze:${m}`); gone(); }}
      onDismiss={() => { calls.push("dismiss"); gone(); }}
    />,
  ));
  const button = host.querySelector<HTMLElement>(b.find);
  expect(button).not.toBeNull();
  await act(async () => press(button!));
  b.called(calls);
  expect(host.querySelector(".ch-toast")).toBeNull();
  // Named, not compared: a failed toBe prints the whole jsdom window.
  const at = document.activeElement;
  expect(at === box ? "the composer" : `${at?.tagName.toLowerCase()}${at?.getAttribute("aria-label") ? ` "${at.getAttribute("aria-label")}"` : ""}`).toBe("the composer");
  expect(box.value).toBe("Hello world");
  expect(box.selectionStart).toBe(5);
  expect(box.selectionEnd).toBe(5);
});
