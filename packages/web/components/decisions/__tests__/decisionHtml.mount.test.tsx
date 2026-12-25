import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

mock.module("../../../hooks/usePageInfo", () => ({ usePageInfo: () => ({ info: { version: 2 }, keys: "" }) }));
mock.module("../../../lib/publishedPageUrls", () => ({ pageMetaUrl: (slug: string) => `https://pages.test/cli/a/${slug}?meta=1` }));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => ({ push() {} }) }));
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh" });
let fail = false;
let fetched = "";
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser,
  Element: dom.window.Element, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (url: string) => {
    fetched = url;
    return new Response('<html><head><style>body{padding:12px}:root{--accent:red} .x{font-family:body}</style></head><body><h2>One explanation</h2><button data-press="answer">Choose</button></body></html>', { status: fail ? 503 : 200, headers: { "X-Cast-Version": "2" } });
  },
});
const { createRoot } = await import("react-dom/client");
const { DecisionHtml, DecisionHtmlLayout, DecisionHtmlAnswers, decisionHtmlFragment } = await import("../DecisionHtml");
afterAll(() => { restore(); closeDomWindow(dom); });

test("full documents retain content and scoped styles", () => {
  const html = decisionHtmlFragment('<html><head><style>body{padding:12px}.x{font-family:body}</style></head><body><h1>Decision</h1></body></html>');
  expect(html).toContain('.decision-html-body{padding:12px}');
  expect(html).toContain('font-family:body');
  expect(html).toContain('<h1>Decision</h1>');
});

test("report renders in native DOM and replaces the context", async () => {
  const pane = document.createElement("div"); document.body.append(pane);
  const root = createRoot(pane);
  await act(async () => { root.render(<DecisionHtml slug="report" decision="d1" fallback={<p>Duplicate context</p>} />); });
  expect(fetched).toContain("?preview=1&r=v2");
  expect(pane.textContent).not.toContain("Duplicate context");
  expect(pane.querySelector("iframe")).toBeNull();
  const shadows = Array.from(pane.querySelectorAll("div")).map(el => el.shadowRoot).filter(Boolean);
  expect(shadows[0]?.textContent).toContain("One explanation");
  await act(() => root.unmount()); pane.remove();
});

test("failed report keeps the decision readable", async () => {
  fail = true;
  const pane = document.createElement("div"); document.body.append(pane);
  const root = createRoot(pane);
  await act(async () => { root.render(<DecisionHtml slug="unavailable" fallback={<p>Original context</p>} />); });
  expect(pane.textContent).toContain("Original context");
  expect(pane.querySelector('[aria-busy="false"]')).not.toBeNull();
  await act(() => root.unmount()); pane.remove();
});


test("answer controls move into the native card once and keep their click handler", async () => {
  fail = false;
  let answers = 0;
  const pane = document.createElement("div"); document.body.append(pane);
  const root = createRoot(pane);
  await act(async () => root.render(<DecisionHtmlLayout><DecisionHtml slug="interactive" /><DecisionHtmlAnswers><button data-answer onClick={() => answers++}>Answer</button></DecisionHtmlAnswers></DecisionHtmlLayout>));
  expect(pane.querySelectorAll("[data-answer]").length).toBe(1);
  const button = pane.querySelector<HTMLButtonElement>("[data-answer]")!;
  expect(button.closest('[slot="decision-answers"]')).not.toBeNull();
  await act(() => button.click());
  expect(answers).toBe(1);
  await act(() => root.unmount()); pane.remove();
});


test("decision kit layout and app theme survive native rendering", () => {
  const html = decisionHtmlFragment('<style>:root{--sol-text:red}</style><dk-pair><dk-before>Before</dk-before><dk-after>After</dk-after></dk-pair><div data-decision-answers></div>');
  expect(html).toContain("<dk-pair>");
  expect(html).toContain("--sol-text:inherit");
  expect(html.match(/<slot/g)?.length).toBe(1);
});
