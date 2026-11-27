// Quoting into the reply is one verb, offered in two places: the floating
// selection toolbar ("❝ Quote into reply", SelectionQuoteToolbar) and the
// gutter quote handle on the keyboard-lit block (MessageReview). Each carries a
// keycap so the shortcut can be learned from the button. Both must name the
// same key, and pressing the key the toolbar names on the lit block (no text
// selected) must quote that block, so either button teaches the one key.

import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";
import { MessageReview } from "../MessageReview";
import { MenuKeyCaps } from "../KeyboardShortcutsHelp";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/conversation/c1",
  pretendToBeVisual: true,
});
// JSDOM has no layout: the review walker scrolls the lit block into view.
(dom.window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  HTMLElement: dom.window.HTMLElement,
  ResizeObserver: NoopResizeObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("the gutter quote handle and the selection toolbar name the same quote key, and that key quotes the block", async () => {
  useInboxStore.setState({ reviewComments: {}, reviewEditingId: null });
  useInboxStore.getState().setReviewTarget("m1", 0);

  const toolbarHost = document.createElement("div");
  const reviewHost = document.createElement("div");
  document.body.append(toolbarHost, reviewHost);
  const toolbarRoot = createRoot(toolbarHost);
  const reviewRoot = createRoot(reviewHost);
  try {
    // The toolbar's keycap, exactly as SelectionQuoteToolbar renders it.
    await act(() => toolbarRoot.render(<MenuKeyCaps action="conv.review" className="contents" />));
    const toolbarKey = (toolbarHost.textContent ?? "").trim();
    expect(toolbarKey).not.toBe("");

    await act(() =>
      reviewRoot.render(
        <MessageReview
          conversationId="c1"
          messageId="m1"
          content={"first block\n\nsecond block"}
          renderBlock={(c) => <p>{c}</p>}
        />,
      ),
    );
    const handle = reviewHost.querySelector(".cc-block-quote-key");
    expect(handle).not.toBeNull();
    const gutterKey = (handle!.textContent ?? "").trim();

    // One verb, one key: the gutter handle names the toolbar's key.
    expect({ gutterKey }).toEqual({ gutterKey: toolbarKey });

    // ...and that key, pressed on the lit block with nothing selected, quotes it.
    const region = reviewHost.querySelector(".cc-msg-review") as HTMLElement;
    await act(async () => {
      region.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: toolbarKey.toLowerCase(), bubbles: true, cancelable: true }),
      );
    });
    const quoted = (useInboxStore.getState().reviewComments.c1 ?? []).filter((c) => c.messageId === "m1");
    expect(quoted.map((c) => c.blockIndex)).toEqual([0]);
  } finally {
    await act(() => {
      toolbarRoot.unmount();
      reviewRoot.unmount();
    });
    useInboxStore.setState({ reviewComments: {}, reviewEditingId: null });
  }
});
