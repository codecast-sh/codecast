import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import type { ChatMessageView } from "./chatTypes";

// "More reactions" hands the OS emoji picker a focused field: the desktop shell
// opens the picker on it, and whatever emoji the picker types is the reaction.
test("more reactions opens the OS emoji picker and reacts with what it types", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/c1" });
  const shellCalls: string[] = [];
  (dom.window as any).__CODECAST_ELECTRON__ = { call: async (name: string) => { shellCalls.push(name); return true; } };
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ChatMessage } = await import("./ChatMessage");
  const message: ChatMessageView = { id: "m1", author: { id: "u1", name: "Ashot" }, content: "deployed", createdAt: Date.UTC(2026, 10, 27, 18) };
  const reacted: string[] = [];
  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () =>
      root.render(<ChatMessage message={message} channelId="c1" now={message.createdAt} onReact={(_id, emoji) => reacted.push(emoji)} />),
    );
    await React.act(async () => document.querySelector<HTMLButtonElement>('button[title="More reactions"]')!.click());
    const field = document.querySelector<HTMLInputElement>(".ch-emoji-field-input");
    assert.ok(field, "picker field rendered");
    assert.equal(document.activeElement, field, "field focused for the OS picker to type into");
    assert.deepEqual(shellCalls, ["showEmojiPanel"]);
    assert.equal(document.querySelector(".ch-emoji-field-keys"), null, "no shortcut hint once the shell opened the panel");

    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await React.act(async () => {
      setValue.call(field, "✅");
      field!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual(reacted, ["✅"]);
    assert.equal(document.querySelector(".ch-emoji-field-input"), null, "picker closes after the reaction");
  } finally {
    await React.act(async () => root.unmount());
    restore();
  }
}, 120_000);
