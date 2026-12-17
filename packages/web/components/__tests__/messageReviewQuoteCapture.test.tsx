// A quote taken from an agent reply and sent must read as current on the rail
// while the reply is unchanged (ct-112565). Each case here captures the quote
// the way the selection toolbar does (resolveQuoteSelection over a rendered
// reply) and resolves it the way the rail does (resolveProseAnchor against the
// text of each quote unit, quoteUnitText, which MessageReview's measure()
// reads), then checks the rail itself draws no moved/outdated tag.
//
// jsdom has no selection engine, so the Selection is a stand-in over a real
// Range, shaped the way Chrome answers: a triple-click's range starts at the
// end of the block before or ends at the start of the block after, and a
// selection inside a canvas is reported collapsed at the host with its words
// only in getComposedRanges.

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { resolveProseAnchor } from "@codecast/shared/comments";
import { useInboxStore } from "../../store/inboxStore";
import { MessageReview } from "../MessageReview";
import { resolveQuoteSelection } from "../../lib/quoteSelection";
import { getQuoteUnits, quoteUnitText } from "../../lib/quoteUnits";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/conversation/c1",
  pretendToBeVisual: true,
});

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// jsdom lays nothing out; the resolver only needs a range with a size.
(dom.window.Range.prototype as unknown as { getBoundingClientRect: () => object }).getBoundingClientRect = () =>
  ({ left: 0, top: 0, width: 10, height: 10 });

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

afterEach(() => useInboxStore.setState({ reviewComments: {} }));

// The canvas in rp-39656: a call card drawn into a shadow root.
const CARD_ONE = "About 10 min, any time after 9am. California Advanced Imaging sent the 7/7 imaging bill here. They hung up on the phone agent twice, so it has to be you.";
const CANVAS = `<style>h3{margin:0}</style><div class="cards">`
  + `<p>Two calls of 10 to 15 minutes each pay off $389.79. Do Creditors Bureau first: it's been in collections since 10/30.</p>`
  + `<section><h3>1. Creditors Bureau USA: $203.98</h3><p>${CARD_ONE}</p></section>`
  + `<section><h3>2. Farallon Medical Alliance: $185.81</h3><p>About 15 min. This is the hospital doctors' bill from the July appendectomy.</p></section>`
  + `</div>`;

// An agent reply as the transcript draws it: blocks with a newline between them.
function Reply() {
  const canvas = (el: HTMLDivElement | null) => {
    if (el && !el.shadowRoot) el.attachShadow({ mode: "open" }).innerHTML = CANVAS;
  };
  return (
    <>
      <p id="b0">The two medical bills are ready to call about.</p>{"\n"}
      <p id="b1">Creditors Bureau has been in collections since October, so it goes first.</p>{"\n"}
      <div id="b2" style={{ contain: "layout paint" }}><div ref={canvas} className="cc-canvas-host" /></div>{"\n"}
      <ul>{"\n"}<li id="b3">Pay by card on the call when they offer a link.</li>{"\n"}<li id="b4">Ask each to remove the debt from all three credit bureaus.</li>{"\n"}</ul>{"\n"}
      <p id="b5">When you're done, reply here with how each call went.</p>
    </>
  );
}

async function mount() {
  const host = document.createElement("div");
  host.id = "msg-m1";
  host.style.overflowY = "auto";
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(() => root.render(<MessageReview conversationId="c1" messageId="m1" content="reply" renderBlock={() => <Reply />} />));
  const content = host.querySelector(".cc-content") as HTMLElement;
  return {
    host,
    content,
    text: (id: string) => host.querySelector(`#${id}`)!.firstChild as Text,
    async unmount() {
      await act(() => root.unmount());
      host.remove();
    },
  };
}

type Pt = [Node, number];
function select([sn, so]: Pt, [en, eo]: Pt) {
  const range = document.createRange();
  range.setStart(sn, so);
  range.setEnd(en, eo);
  (dom.window as unknown as { getSelection: () => Partial<Selection> }).getSelection = () => ({
    rangeCount: 1,
    isCollapsed: false,
    getRangeAt: () => range,
    toString: () => range.toString(),
  });
}

function selectInCanvas(content: HTMLElement, pick: (shadow: ShadowRoot) => [Text, number, Text, number]) {
  const shadow = content.querySelector(".cc-canvas-host")!.shadowRoot!;
  const [sn, so, en, eo] = pick(shadow);
  const words = document.createRange();
  words.setStart(sn, so);
  words.setEnd(en, eo);
  (dom.window as unknown as { getSelection: () => Partial<Selection> }).getSelection = () => ({
    rangeCount: 1,
    isCollapsed: true,
    toString: () => words.toString(),
    getComposedRanges: (() => [{ startContainer: sn, startOffset: so, endContainer: en, endOffset: eo, collapsed: false }]) as unknown as Selection["getComposedRanges"],
  });
}

// Capture the live selection, then resolve it as the rail does.
function captureAndResolve(content: HTMLElement) {
  const sel = resolveQuoteSelection();
  expect(sel).not.toBeNull();
  const blocks = getQuoteUnits(content).map(quoteUnitText);
  return { sel: sel!, placement: resolveProseAnchor({ text: sel!.quote, index: sel!.blockIndex }, blocks) };
}

const sentRow = (id: string, blockIndex: number, quote: string) => ({
  id, messageId: "m1", blockIndex, quote, body: "", createdAt: 1, sent: { sentAt: 1, conversationId: "c1" },
});

test("quotes captured from a reply resolve current and draw no moved or outdated tag", async () => {
  const m = await mount();
  try {
    const t = m.text;
    const cases: Array<[string, () => void, number]> = [
      ["a drag inside one paragraph", () => select([t("b1"), 10], [t("b1"), 40]), 1],
      ["a triple-click that starts at the end of the block before", () => select([t("b0"), t("b0").length], [t("b1"), t("b1").length]), 1],
      ["a triple-click that ends at the start of the block after", () => select([t("b0"), 0], [t("b1"), 0]), 0],
      ["a selection across two paragraphs", () => select([t("b0"), 4], [t("b1"), 20]), 0],
      ["a list item", () => select([t("b4"), 0], [t("b4"), t("b4").length]), 4],
      ["a drag inside a canvas", () => selectInCanvas(m.content, (s) => {
        const p = s.querySelectorAll("p")[1].firstChild as Text;
        return [p, 0, p, 136];
      }), 2],
      ["a triple-click on a canvas heading", () => selectInCanvas(m.content, (s) => {
        const h = s.querySelectorAll("h3")[1].firstChild as Text;
        return [h, 0, h, h.length];
      }), 2],
    ];
    const rows = [];
    for (const [name, make, unit] of cases) {
      make();
      const { sel, placement } = captureAndResolve(m.content);
      expect({ name, blockIndex: sel.blockIndex, state: placement.state }).toEqual({ name, blockIndex: unit, state: "current" });
      rows.push(sentRow(`q${rows.length}`, sel.blockIndex, sel.quote));
    }

    // The rail draws each as Sent with no anchor tag.
    await act(() => useInboxStore.setState({ reviewComments: { c1: rows } }));
    for (const r of rows) {
      const card = m.host.querySelector(`[data-review-comment='${r.id}']`);
      expect(card?.querySelector("[data-state='sent']")).not.toBeNull();
      expect(card?.querySelector("[data-anchor-state]") ?? null).toBeNull();
    }
  } finally {
    await m.unmount();
  }
});

test("a sent quote reads outdated once its text leaves the reply", async () => {
  const host = document.createElement("div");
  host.id = "msg-m1";
  document.body.appendChild(host);
  const root = createRoot(host);
  const paragraphs = (c: string) => <>{c.split("\n\n").map((p, i) => <p key={i}>{p}</p>)}</>;
  const render = (c: string) => act(() => root.render(<MessageReview conversationId="c1" messageId="m1" content={c} renderBlock={paragraphs} />));
  const card = () => host.querySelector("[data-review-comment='q']");
  try {
    await act(() => useInboxStore.setState({ reviewComments: { c1: [sentRow("q", 1, "Creditors Bureau goes first.")] } }));
    await render("Two bills.\n\nCreditors Bureau goes first.\n\nReply when done.");
    expect(card()?.querySelector("[data-state='sent']")).not.toBeNull();
    expect(card()?.querySelector("[data-anchor-state]") ?? null).toBeNull();

    await render("Two bills.\n\nReply when done.");
    expect(card()?.querySelector("[data-anchor-state='outdated']")).not.toBeNull();
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
});
