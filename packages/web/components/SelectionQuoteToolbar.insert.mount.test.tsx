import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

// ct-106841. A person replying to an agent selected a term in the agent's
// message (`opened_forbidden`) and wanted it in the reply they were typing. The
// selection toolbar offered only "Quote into reply", which adds a separate quote
// card, so they copied, clicked back into the composer and pasted by hand. The
// toolbar must also offer an action that puts the selected words into the reply
// text itself, leaving what was already typed in place.
test("the selection toolbar can drop the selected words into the reply being typed", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(
    `<div id="msg-m1"><div class="cc-msg-review"><div class="cc-content">` +
      `<p>The check returned <code id="term">opened_forbidden</code> for that row.</p>` +
      `</div></div></div>` +
      `<form><textarea data-chat-input>Why do we get this</textarea></form>` +
      `<div id="root"></div>`,
    { url: "https://local.codecast.sh/", pretendToBeVisual: true },
  );
  const win = dom.window;
  const restore = replaceGlobals({
    window: win,
    document: win.document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    ShadowRoot: win.ShadowRoot,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // jsdom has no layout: give the selection a box so the toolbar places itself.
  (win.Range.prototype as any).getBoundingClientRect = () => ({ left: 100, top: 200, width: 120, height: 16, right: 220, bottom: 216, x: 100, y: 200 });
  (win.Range.prototype as any).getClientRects = () => [];
  (win.HTMLElement.prototype as any).scrollIntoView = () => {};

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { SelectionQuoteToolbar } = await import("./SelectionQuoteToolbar");
  const { useInboxStore } = await import("../store/inboxStore");
  const root = createRoot(win.document.getElementById("root")!);
  try {
    await React.act(async () => root.render(<SelectionQuoteToolbar conversationId="conv-1" />));

    // Double-click the term: select exactly its text.
    const term = win.document.getElementById("term")!;
    const range = win.document.createRange();
    range.selectNodeContents(term);
    const sel = win.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    assert.equal(sel.toString(), "opened_forbidden");
    await React.act(async () => {
      win.document.dispatchEvent(new win.Event("selectionchange"));
      win.document.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
    });

    const toolbar = win.document.querySelector<HTMLElement>(".cc-sel-toolbar");
    assert.ok(toolbar, "selecting words in an agent's message shows the selection toolbar");
    const buttons = [...toolbar.querySelectorAll<HTMLButtonElement>("button")];
    const labels = buttons.map((b) => (b.textContent ?? "").trim());

    // Anything other than the quote-card action and the file opener.
    const insert = buttons.find((b) => {
      const t = (b.textContent ?? "").toLowerCase();
      return !t.includes("quote into reply") && !t.includes("open in files");
    });
    assert.ok(
      insert,
      `the toolbar offers a way to put the selection into the reply text, but its only actions are: ${JSON.stringify(labels)}`,
    );

    await React.act(async () => {
      insert.click();
      await new Promise((r) => setTimeout(r, 50));
    });

    const textarea = win.document.querySelector<HTMLTextAreaElement>("[data-chat-input]")!;
    const draft = String(useInboxStore.getState().getDraft?.("conv-1")?.draft_message ?? "");
    const inReply = textarea.value.includes("opened_forbidden") || draft.includes("opened_forbidden");
    assert.ok(inReply, `the selected words land in the reply text (composer: ${JSON.stringify(textarea.value)}, draft: ${JSON.stringify(draft)})`);
    const comments = useInboxStore.getState().reviewComments?.["conv-1"] ?? [];
    assert.equal(Array.isArray(comments) ? comments.length : 0, 0, "inserting the words does not add a quote card");
  } finally {
    await React.act(async () => root.unmount());
    restore();
    closeDomWindow(dom);
  }
}, 120_000);
