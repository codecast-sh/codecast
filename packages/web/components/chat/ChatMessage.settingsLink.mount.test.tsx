import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import type { ChatMessageView } from "./chatTypes";

// ct-106892: the provisioning agent told Armen to "go to Settings → Team →
// Machines and press Join" in plain text, and he spent four minutes finding it.
// Written with the address, the same message carries a link that opens the
// Machines section in place: the settings dialog in this window, no new tab.
test("a /settings/team#machines address in a chat message opens Team's Machines in place", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://codecast.sh/chat/c1" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { ChatMessage } = await import("./ChatMessage");
  const { useInboxStore } = await import("../../store/inboxStore");
  const { peekSettingsAnchor, clearSettingsAnchor } = await import("../../lib/settingsSections");
  const message: ChatMessageView = {
    id: "m1",
    author: { id: "u1", name: "Ashot" },
    content: "Join it: open https://codecast.sh/settings/team#machines and press Join on union-team-armen",
    createdAt: Date.UTC(2026, 11, 7, 22, 6),
  };
  const opened: (string | undefined)[] = [];
  const realOpen = useInboxStore.getState().openSettingsModal;
  useInboxStore.setState({ openSettingsModal: (section?: string) => opened.push(section) } as any);
  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () =>
      root.render(<MemoryRouter><ChatMessage message={message} channelId="c1" now={message.createdAt} /></MemoryRouter>),
    );
    const link = document.querySelector<HTMLAnchorElement>('a[href*="/settings/team"]');
    assert.ok(link, "the address renders as a link");
    assert.notEqual(link!.getAttribute("target"), "_blank", "the link opens in this window, not a new tab");
    const click = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await React.act(async () => { link!.dispatchEvent(click); });
    assert.ok(click.defaultPrevented, "the click is handled in the app, not a page load");
    assert.deepEqual(opened, ["team"], "Settings opens on Team");
    assert.equal(peekSettingsAnchor(), "#machines", "the Machines section is handed the fragment to scroll to");
  } finally {
    await React.act(async () => root.unmount());
    useInboxStore.setState({ openSettingsModal: realOpen } as any);
    clearSettingsAnchor();
    restore();
  }
}, 120_000);
