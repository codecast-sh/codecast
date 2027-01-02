import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { previewDecisionPage } from "../../../../cli/src/decisionKit";
import { pageServingOrigin } from "@codecast/shared/contracts";
import { getConvexUrl } from "../../../lib/convexUrl";

let info: Record<string, unknown> | undefined;
let error: Error | undefined;
mock.module("../../../hooks/usePageInfo", () => ({ usePageInfo: () => ({ info, keys: "", error }) }));
mock.module("../../PublishedPageEmbed", () => ({
  PublishedPageEmbed: ({ slug }: { slug: string }) => <iframe title={slug} />,
  PreloadPublishedPage: () => null,
  PageNote: ({ slug, state }: { slug: string; state: string }) => <a data-page-embed-note={state} href={`/a/${slug}`}>open</a>,
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => ({ push() {} }) }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh" });
let source = "";
let fail = false;
let fetched = "";
const w = dom.window;
const restore = replaceGlobals({
  window: w, document: w.document, DOMParser: w.DOMParser, NodeFilter: w.NodeFilter, getComputedStyle: w.getComputedStyle.bind(w),
  Element: w.Element, navigator: w.navigator, HTMLElement: w.HTMLElement, Node: w.Node, IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (url: string) => {
    fetched = url;
    return new Response(source, { status: fail ? 503 : 200, headers: { "X-Cast-Version": "2" } });
  },
});
const { createRoot } = await import("react-dom/client");
const { DecisionHtml, DecisionHtmlLayout, DecisionHtmlAnswers } = await import("../DecisionHtml");
const { loadDecisionKit } = await import("../../../lib/decisionKit");
await loadDecisionKit();
afterAll(() => { restore(); closeDomWindow(dom); });
beforeEach(() => { info = { version: 2 }; error = undefined; fail = false; });

const KIT_PAGE = readFileSync(join(import.meta.dir, "../../../../../docs/line/decision-kit/example.html"), "utf8");
let pages = 0;

async function show(html: string, ui: (slug: string) => React.ReactNode = (slug) => <DecisionHtml slug={slug} decision="d1" words={<p>The asker's words</p>} />) {
  source = html;
  const pane = document.createElement("div");
  document.body.append(pane);
  const root = createRoot(pane);
  await act(async () => { root.render(ui(`page-${++pages}`)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const page = Array.from(pane.querySelectorAll("div")).map((el) => el.shadowRoot).find(Boolean) as ShadowRoot;
  return { pane, page, async close() { await act(() => root.unmount()); pane.remove(); } };
}
const plain = (body: string, head = "") => `<html><head>${head}</head><body>${body}</body></html>`;

test("the kit's example page keeps every sender, side, time, fault, diff and count", async () => {
  const { pane, page, close } = await show(previewDecisionPage(KIT_PAGE));
  expect(fetched).toContain("?preview=1&r=v2");
  expect(pane.querySelector("iframe")).toBeNull();

  const source = new w.DOMParser().parseFromString(KIT_PAGE, "text/html");
  const messages = Array.from(source.querySelectorAll("dk-msg"));
  expect(messages.length).toBeGreaterThan(8);
  expect(Array.from(page.querySelectorAll("dk-msg"), (m) => ["from", "channel", "time"].map((a) => m.getAttribute(a)).join("|")))
    .toEqual(messages.map((m) => ["from", "channel", "time"].map((a) => m.getAttribute(a)).join("|")));
  expect(page.querySelectorAll("dk-msg .dk-meta b").length).toBe(messages.length);
  expect(page.querySelectorAll("dk-msg[us]").length).toBe(source.querySelectorAll("dk-msg[us]").length);
  expect(page.querySelector("dk-msg[miss] .dk-note")?.textContent).toContain("Sent 58 minutes after the reading began");
  expect(page.querySelector(".dk-who")?.textContent).toContain("Ines Okafor");
  expect(page.querySelector(".dk-subject")?.textContent).toContain("You're booked");

  const [code, prose] = Array.from(page.querySelectorAll("dk-diff"));
  expect(code.querySelector(".dk-minus")?.textContent).toContain("doorsClose");
  expect(code.querySelector(".dk-plus")?.textContent).toContain("doorsOpen");
  expect(prose.querySelector("ins")?.textContent).toContain("{{ author }}");
  expect(page.querySelector("dk-view a")?.getAttribute("href")).toStartWith("https://codecast.sh/view?ref=shop");
  await close();
});

test("the page's headline gives way to the card's question; its bottom line stays", async () => {
  const { page, close } = await show(previewDecisionPage(KIT_PAGE));
  const css = Array.from(page.querySelectorAll("style"), (s) => s.textContent).join("");
  expect(css).toContain("page-html.dk-framed main>header>h1{display:none}");
  expect(page.querySelector("page-html.dk-framed main > header > p")?.textContent).toContain("I would ship the timing now");
  // The kit's stylesheet is the app's own, so its labels drawn from attributes survive.
  expect(css).toContain("content:attr(label)");
  await close();
});

// The flip between shots, and the tally, select with `:scope >`, which jsdom matches nothing for inside a shadow tree.
test("a screenshot from our own storage is drawn", async () => {
  // Where `cast publish` serves a page's own pictures from.
  const shot = `${pageServingOrigin(new URL(getConvexUrl()).origin)}/cli/a/report/_v/1/_pic/abc`;
  const { page, close } = await show(previewDecisionPage(`<html><head><link rel="stylesheet" href="cast:decision-kit"></head><body><main><dk-shots><dk-shot label="Today" src="${shot}" alt="Before"></dk-shot><dk-shot label="With the change" src="${shot}2" alt="After"></dk-shot></dk-shots></main></body></html>`));
  expect(Array.from(page.querySelectorAll("dk-shot img"), (i) => i.getAttribute("src"))).toEqual([shot, `${shot}2`]);
  await close();
});

test("kit elements carry no script: a handler or a script address never reaches the page", async () => {
  const { page, close } = await show(previewDecisionPage(`<html><head><link rel="stylesheet" href="cast:decision-kit"></head><body><main><dk-board><dk-finding href="javascript:alert(1)" count="1 of 2">Late</dk-finding></dk-board><dk-view href="javascript:alert(1)">Open</dk-view></main></body></html>`));
  expect(page.innerHTML).not.toContain("javascript:");
  expect(page.textContent).toContain("Late");
  await close();
});

test("a finding opens a section of its page here, and any other page in a tab of its own", async () => {
  await import("../../../../shared/decisionKit/decision-kit.js");
  const root = document.createElement("main");
  root.innerHTML = '<dk-board><dk-finding href="#late">Late</dk-finding><dk-finding href="https://elsewhere.example/">Away</dk-finding></dk-board>';
  (window as any).decisionKit.draw(root, "https://app.test");
  expect(Array.from(root.querySelectorAll("a.dk-finding-row"), (a) => [a.getAttribute("target"), a.getAttribute("rel")])).toEqual([[null, null], ["_blank", "noreferrer"]]);
});

test("a page with something of its own to run or load is shown whole in its frame", async () => {
  for (const html of [
    plain("<div id=x></div><script>x.textContent='Built here'</script>"),
    plain('<button onclick="go()">Go</button>'),
    plain('<img src="https://elsewhere.example/a.png">'),
    plain("<p>Styled</p>", '<link rel="stylesheet" href="https://elsewhere.example/a.css">'),
    previewDecisionPage(KIT_PAGE).replace("</main>", "</main><script>own()</script>"),
  ]) {
    const { pane, page, close } = await show(html);
    expect(pane.querySelector("iframe")).not.toBeNull();
    expect(page).toBeUndefined();
    expect(pane.querySelector("[data-decision-words]")).not.toBeNull();
    await close();
  }
});

test("a plain page keeps its styles, and the app's colours stand in for the publish route's", async () => {
  const { page, close } = await show(previewDecisionPage(plain("<h1>Decision</h1><p class=card-body>One</p>", "<style>body{padding:12px}.card-body{color:red}</style>")));
  const css = Array.from(page.querySelectorAll("style"), (s) => s.textContent).join("");
  expect(css).toContain("page-body{padding:12px}");
  expect(css).toContain(".card-body{color:red}");
  expect(css).not.toContain("--sol-bg:");
  expect(page.querySelector("page-body h1")?.textContent).toBe("Decision");
  await close();
});

test("what the asker wrote waits behind one press beside the page", async () => {
  const { pane, close } = await show(plain("<h2>One explanation</h2>"));
  expect(pane.textContent).not.toContain("The asker's words");
  const fold = pane.querySelector<HTMLDetailsElement>("[data-decision-words]")!;
  await act(async () => { fold.open = true; fold.dispatchEvent(new w.Event("toggle")); });
  expect(pane.textContent).toContain("The asker's words");
  await close();
});

test("a page that failed, is locked or is gone says so with its link, over the asker's words", async () => {
  for (const [state, unread] of [["failed", false], ["failed", true], ["locked", false], ["missing", false]] as const) {
    fail = state === "failed" && !unread;
    info = { version: 2, ...(state !== "failed" ? { [state]: true } : {}) };
    if (unread) { info = undefined; error = new Error("no answer"); }
    const { pane, close } = await show(plain("<p>Hidden</p>"));
    expect(pane.textContent).toContain("The asker's words");
    expect(pane.querySelector(`[data-page-embed-note=${state}]`)?.getAttribute("href")).toContain("/a/page-");
    expect(pane.querySelector('[aria-busy="false"]')).not.toBeNull();
    await close();
  }
});

test("the live answers follow the page, once, where none of its styles or placeholders reach them", async () => {
  for (const page of [
    plain("<p>Why</p>"),
    plain("<div hidden><div data-decision-answers><p>Placeholder</p></div></div><footer>End</footer>"),
    plain('<div style="display:none"><dk-answers><dk-answer><h3>Static choice</h3></dk-answer></dk-answers></div>'),
    plain("<p>Why</p>", "<style>::slotted(*){display:none!important}:host{display:none!important}button,[data-answer]{opacity:0}*{pointer-events:none}</style>"),
    plain('<div style="position:fixed;inset:0;z-index:99999">Cover</div>'),
  ]) {
    let answers = 0;
    const { pane, page: root, close } = await show(page, (slug) => (
      <DecisionHtmlLayout><DecisionHtml slug={slug} /><DecisionHtmlAnswers><button data-answer onClick={() => answers++}>Answer</button></DecisionHtmlAnswers></DecisionHtmlLayout>
    ));
    expect(root).toBeDefined();
    expect(root.querySelector("slot")).toBeNull();
    expect(root.textContent).not.toContain("Static choice");
    expect(pane.querySelectorAll("[data-answer]").length).toBe(1);
    const button = pane.querySelector<HTMLButtonElement>("[data-answer]")!;
    // Not a light child of the page's host, which `:host` hides and a missing slot drops.
    expect(root.host.contains(button)).toBe(false);
    // The box that clips the page and holds its fixed and stacked parts ends before the answers.
    const box = root.host.parentElement!;
    expect(box.style.contain).toBe("layout paint");
    expect(box.style.isolation).toBe("isolate");
    expect(box.contains(button)).toBe(false);
    expect(box.compareDocumentPosition(button) & w.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (let el: HTMLElement | null = button; el && el !== pane; el = el.parentElement) expect(getComputedStyle(el).display).not.toBe("none");
    await act(() => button.click());
    expect(answers).toBe(1);
    await close();
  }
});
