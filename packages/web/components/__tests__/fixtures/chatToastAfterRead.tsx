// ct-111154: a loud chat toast must leave once its line has been read in the
// room. Run through hooks/useChatToasts.read.test.ts (mock.module leaks across
// files, so this fixture runs in its own process).
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { create } from "zustand";
import { replaceGlobals } from "../../../test-helpers/globals";
import { withTeamRoster } from "../../../test-helpers/teamRoster";
import { realInboxStore, restoreInboxStoreAfterAll } from "../mockInboxStore";

restoreInboxStoreAfterAll();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { dom.window.close(); restore(); });
document.hasFocus = () => true;
const useInboxStore = create<any>(() => ({}));
mock.module("../../../store/inboxStore", () => ({
  ...realInboxStore,
  useInboxStore,
  useTrackedStore: () => useInboxStore(),
}));
mock.module("next/navigation", () => ({ useRouter: () => ({ push() {} }) }));
mock.module("../../../lib/sounds", () => ({ soundChatMessage() {} }));

// The toasts on screen, by id, as sonner keeps them.
const onScreen = new Map<string, { duration?: number }>();
mock.module("sonner", () => ({
  toast: Object.assign(() => {}, {
    custom: (_render: unknown, opts: { id: string; duration?: number }) => { onScreen.set(opts.id, opts); return opts.id; },
    dismiss: (id?: string) => { if (id === undefined) onScreen.clear(); else onScreen.delete(id); },
  }),
}));
const { useChatToasts } = await import("../../../hooks/useChatToasts");
const { markChatRailLive } = await import("../../../lib/chatLive");
markChatRailLive();

test("a loud DM toast leaves once the DM is read in the room", async () => {
  const channelId = "dm-manuel";
  const earlier = { _id: "earlier", user_id: "manuel", created_at: Date.now(), preview: "Earlier line", author_kind: "agent" };
  const row = { channel_id: channelId, last_message: earlier, unread: 0, unread_mentions: 0, notify_level: "all", joined: true, sort_at: Date.now() };
  useInboxStore.setState({
    currentUser: { _id: "viewer" },
    chatRail: [row],
    chatMessages: {},
    chatChannels: { [channelId]: { name: "", kind: "dm", dm_key: "team:manuel:viewer" } },
    ...withTeamRoster([{ _id: "manuel", name: "Manuel - Deal Assistant", is_bot: true }]),
  });
  function Probe() { useChatToasts(); return null; }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Probe />));
    // The agent's DM arrives while the person is elsewhere: a loud card.
    const dm = { ...earlier, _id: "fee-question", preview: "Armen, a fee question for you" };
    await act(async () => useInboxStore.setState({
      chatRail: [{ ...row, last_message: dm, unread: 1, unread_mentions: 1 }],
      chatMessages: { "fee-question": { ...dm, channel_id: channelId, content: dm.preview } },
    }));
    expect([...onScreen.keys()]).toEqual(["chat-loud:fee-question"]);

    // The person opens the DM some other way (the rail, the inbox) and reads
    // it: the room's unread count clears, its newest line still that DM.
    await act(async () => useInboxStore.setState({
      chatRail: [{ ...row, last_message: dm, unread: 0, unread_mentions: 0 }],
    }));
    // The card that points at it must be gone; it would open a line already read.
    expect([...onScreen.keys()]).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
