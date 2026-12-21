import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import type { ChatMessageView } from "./chatTypes";

const message: ChatMessageView = { id: "m1", author: { id: "u1", name: "Ashot" }, content: "deployed", createdAt: Date.UTC(2026, 10, 27, 18) };

/** Mounts one message, presses "More reactions", and hands the test the page. */
async function openPicker(opts: { shell?: (name: string) => Promise<unknown>; platform?: string }) {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/c1" });
  if (opts.shell) (dom.window as any).__CODECAST_ELECTRON__ = { call: opts.shell };
  if (opts.platform) Object.defineProperty(dom.window.navigator, "platform", { value: opts.platform });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ChatMessage } = await import("./ChatMessage");
  const reacted: string[] = [];
  const root = createRoot(document.getElementById("root")!);
  await React.act(async () =>
    root.render(<ChatMessage message={message} channelId="c1" now={message.createdAt} onReact={(_id, emoji) => reacted.push(emoji)} />),
  );
  await React.act(async () => document.querySelector<HTMLButtonElement>('button[title="More reactions"]')!.click());
  const field = () => document.querySelector<HTMLInputElement>(".ch-emoji-field-input");
  const type = async (text: string) => {
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await React.act(async () => {
      setValue.call(field(), text);
      field()!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const close = async () => {
    await React.act(async () => root.unmount());
    restore();
  };
  const pressMore = () => React.act(async () => document.querySelector<HTMLButtonElement>('button[title="More reactions"]')!.click());
  return { field, type, reacted, close, pressMore, window: dom.window };
}

// The desktop app: the shell opens the OS panel, which is the whole picker. Our
// field stays focused for the panel to type into, and shows nothing.
test("in the desktop app, more reactions opens the OS panel on an invisible field", async () => {
  const shellCalls: string[] = [];
  const page = await openPicker({ shell: async (name) => { shellCalls.push(name); return true; }, platform: "MacIntel" });
  try {
    assert.ok(page.field(), "picker field rendered");
    assert.equal(document.activeElement, page.field(), "field focused for the OS panel to type into");
    assert.deepEqual(shellCalls, ["showEmojiPanel"]);
    assert.ok(page.field()!.classList.contains("ch-emoji-field-input-hidden"), "field is invisible");
    assert.equal(document.querySelector(".ch-emoji-field-shown"), null, "no box drawn beside the OS panel");
    assert.equal(document.querySelector(".ch-emoji-field-keys"), null, "no key hint");

    // The panel closed on its own (Escape goes to it, not the page): the next
    // press opens it again on a fresh field instead of closing the picker.
    const first = page.field();
    await page.pressMore();
    assert.deepEqual(shellCalls, ["showEmojiPanel", "showEmojiPanel"]);
    assert.ok(page.field() && page.field() !== first, "a fresh field for the panel");
    assert.equal(document.activeElement, page.field());

    await page.type("✅");
    assert.deepEqual(page.reacted, ["✅"]);
    assert.equal(page.field(), null, "picker closes after the reaction");
  } finally {
    await page.close();
  }
}, 120_000);

// A desktop app too old to open the panel: the key hint is the picker.
test("when the shell cannot open the panel, the key hint shows and the field stays invisible", async () => {
  const page = await openPicker({ shell: async () => { throw new Error("No handler registered"); }, platform: "MacIntel" });
  try {
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(document.querySelector(".ch-emoji-field-keys"), "key hint shown");
    assert.ok(document.querySelector(".ch-emoji-field-shown"), "box drawn around the hint");
    assert.ok(page.field()!.classList.contains("ch-emoji-field-input-hidden"), "field is invisible");
    // A press on the hint box must not take focus off the invisible field.
    const down = new page.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
    document.querySelector(".ch-emoji-field-keys")!.dispatchEvent(down);
    assert.equal(down.defaultPrevented, true, "the box keeps focus on the field");
  } finally {
    await page.close();
  }
}, 120_000);

// No shell and no shortcut (a phone, Linux): the field is how you react.
test("with no OS panel to open, the field shows to type or paste into", async () => {
  const page = await openPicker({});
  try {
    assert.equal(page.field()!.classList.contains("ch-emoji-field-input-hidden"), false);
    assert.equal(document.querySelector(".ch-emoji-field-keys"), null);
    await page.type("🎉");
    assert.deepEqual(page.reacted, ["🎉"]);
  } finally {
    await page.close();
  }
}, 120_000);
