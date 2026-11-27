import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import type { ChatMessageView } from "./chatTypes";

// Escape in a message's edit box is a reflex, not a decision to throw away
// what was typed. With changes in the box, Escape keeps them: reopening Edit
// shows the typed text. Escape on an unchanged box still just closes it, and
// Cancel stays the deliberate discard.

const message: ChatMessageView = {
  id: "m1",
  author: { id: "u1", name: "Ashot" },
  content: "teh original wording",
  createdAt: Date.UTC(2026, 10, 27, 9, 20),
};

async function mount() {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/c1" });
  const restore = replaceGlobals({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ChatMessage } = await import("./ChatMessage");
  const edits: Array<[string, string]> = [];
  const root = createRoot(document.getElementById("root")!);
  await React.act(async () =>
    root.render(
      <ChatMessage message={message} channelId="c1" now={message.createdAt} mine onEdit={(id, c) => edits.push([id, c])} />,
    ),
  );
  const box = () => document.querySelector<HTMLTextAreaElement>("textarea.ch-edit-box");
  const openEdit = async () => {
    const more = document.querySelector<HTMLButtonElement>('button[title="More"]');
    assert.ok(more, "More menu button rendered");
    await React.act(async () => more!.click());
    const edit = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    assert.ok(edit, "Edit menu item rendered");
    await React.act(async () => edit!.click());
    assert.ok(box(), "edit box opened");
  };
  const type = async (text: string) => {
    const el = box()!;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await React.act(async () => {
      setter.call(el, text);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const press = async (key: string) => {
    const el = box()!;
    await React.act(async () => {
      el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  };
  const cleanup = async () => {
    await React.act(async () => root.unmount());
    restore();
  };
  return { React, box, openEdit, type, press, edits, cleanup };
}

test("Escape with typed changes keeps them: reopening Edit shows the typed text", async () => {
  const m = await mount();
  try {
    await m.openEdit();
    await m.type("the fixed wording");
    assert.equal(m.box()!.value, "the fixed wording");
    await m.press("Escape");
    // Whether Escape closes the box (keeping a draft) or asks first, the typed
    // text must survive: if the box is still open it still holds it, and if it
    // closed, the next Edit opens on it.
    if (m.box()) {
      assert.equal(m.box()!.value, "the fixed wording", "Escape left the box open but emptied the typed change");
    } else {
      await m.openEdit();
      assert.equal(
        m.box()!.value,
        "the fixed wording",
        "Escape threw away the typed change: reopening Edit showed the saved text instead",
      );
    }
    assert.deepEqual(m.edits, [], "Escape must not save the edit");
  } finally {
    await m.cleanup();
  }
}, 120_000);

test("Escape on an unchanged edit box closes it in one press", async () => {
  const m = await mount();
  try {
    await m.openEdit();
    await m.press("Escape");
    assert.equal(m.box(), null, "unchanged box stays open after Escape");
    assert.ok(document.querySelector(".ch-msg-body")?.textContent?.includes(message.content), "message renders as before");
    assert.deepEqual(m.edits, []);
  } finally {
    await m.cleanup();
  }
}, 120_000);

test("Cancel discards: a later Edit opens on the saved text", async () => {
  const m = await mount();
  try {
    await m.openEdit();
    await m.type("the fixed wording");
    const cancel = document.querySelector<HTMLButtonElement>("button.ch-edit-cancel");
    assert.ok(cancel, "Cancel rendered");
    await m.React.act(async () => cancel!.click());
    assert.equal(m.box(), null, "Cancel closes the editor");
    await m.openEdit();
    assert.equal(m.box()!.value, message.content);
    assert.deepEqual(m.edits, []);
  } finally {
    await m.cleanup();
  }
}, 120_000);
