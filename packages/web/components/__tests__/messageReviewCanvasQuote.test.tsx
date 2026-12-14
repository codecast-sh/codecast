// A quote taken from a canvas (a cast-canvas block, drawn into a shadow root by
// HtmlSnippet) stays on its block while the message is unchanged. The canvas's
// words live in the shadow root, so a block text read from the light DOM alone
// (innerText / textContent of the unit) is empty for it, the quote is found in
// no block, and its card reads OUTDATED moments after it was made (ct-111191,
// replay rp-39170: "Bed touch: start long work so it runs overnight", quoted
// from the day's schedule canvas, showed OUTDATED 24 seconds later).

import { afterAll, expect, test } from "bun:test";
import { act, useLayoutEffect, useRef } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";
import { CANVAS_HOST_CLASS } from "../../lib/quoteUnits";
import { MessageReview } from "../MessageReview";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/conversation/c1",
  pretendToBeVisual: true,
});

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
  ShadowRoot: dom.window.ShadowRoot,
  ResizeObserver: NoopResizeObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// The same shape HtmlSnippet draws: a wrapper (the quote unit) around a host
// whose shadow root holds the canvas.
function Canvas({ html }: { html: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current!;
    (host.shadowRoot ?? host.attachShadow({ mode: "open" })).innerHTML = html;
  }, [html]);
  return <div><div ref={hostRef} className={CANVAS_HOST_CLASS} /></div>;
}

const CANVAS = `<div><p>Mornings are for deep work and getting sessions moving.</p><p>Night</p><p>Bed touch: start long work so it runs overnight</p></div>`;

const blocks = (content: string) => (
  <>
    {content.split("\n\n").map((p, i) => (p === "[canvas]" ? <Canvas key={i} html={CANVAS} /> : <p key={i}>{p}</p>))}
  </>
);

test("a fresh quote from a canvas does not read outdated on an unchanged message", async () => {
  // blockIndex 2 is the canvas: the unit quoteSelection resolves a selection
  // inside the shadow root to, through its host.
  const item = {
    id: "q1",
    messageId: "m1",
    blockIndex: 2,
    quote: "Bed touch: start long work so it runs overnight",
    body: "This is optional and would happen on my Daylight tablet.",
    createdAt: 1,
  };
  useInboxStore.setState({ reviewComments: { c1: [item] } });

  const host = document.createElement("div");
  host.style.overflowY = "auto";
  document.body.appendChild(host);
  const root = createRoot(host);
  const content = "3. Two or three choices, chosen by the time of day.\n\n4. The shape of the day.\n\n[canvas]\n\n5. Reviews come in three kinds.";
  const state = () => host.querySelector("[data-review-comment='q1'] [data-anchor-state]")?.getAttribute("data-anchor-state") ?? null;

  try {
    await act(() => root.render(<MessageReview conversationId="c1" messageId="m1" content={content} renderBlock={blocks} />));
    expect(host.querySelector("[data-review-comment='q1']")).not.toBeNull();
    expect(state()).toBeNull();
    expect(useInboxStore.getState().reviewComments.c1).toEqual([item]);
  } finally {
    await act(() => root.unmount());
    useInboxStore.setState({ reviewComments: {} });
  }
});
