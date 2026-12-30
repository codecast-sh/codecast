import { PAGE_BODY, PAGE_CONTAINER, PAGE_HTML, PAGE_ROOT_CLASS, scopePageCss } from "../../shared/render/scopePageCss";
import { sanitizePageHtml } from "./canvasSanitize";
import { loadDecisionKit, type DecisionKit } from "./decisionKit";
import { isTrustedAbsoluteImageSrc } from "./trustedImageOrigins";

// A decision's published page, drawn as part of its card
// (components/decisions/DecisionHtml). A page written with the decision kit is
// markup the kit draws, so the card takes the markup, sanitized, and runs the
// kit itself. A page that brings anything of its own to run or load would lose
// it to the sanitizer, so it is not taken apart: it is shown in its frame.

export type DecisionPage = { source: string; kit: DecisionKit };

/** Where the live answers go: `<slot name>` in the page, the matching light child in the card. */
export const ANSWER_SLOT = "decision-answers";

// In a card the page continues the question above it, on the card's surface and from its left edge.
const IN_CARD_CSS = `${PAGE_BODY}{background:transparent}${PAGE_BODY}>main{padding:.25rem 0 0}`;

/** Parts only a document of its own can run or load. */
const OWN_DOCUMENT = "script, iframe, object, embed, canvas, form, link[rel~=stylesheet], [srcset], [srcdoc]";
const REMOTE_CSS = /@import|url\(\s*["']?\s*(https?:)?\/\//i;

function needsOwnDocument(doc: Document): boolean {
  if (doc.querySelector(OWN_DOCUMENT)) return true;
  if (Array.from(doc.querySelectorAll("style")).some((el) => REMOTE_CSS.test(el.textContent ?? ""))) return true;
  return Array.from(doc.querySelectorAll("*")).some((el) =>
    Array.from(el.attributes).some((a) => a.name.startsWith("on") || (a.name === "src" && !isTrustedAbsoluteImageSrc(a.value))));
}

function replaceWithText(el: Element, tag: "pre" | "template", text: string) {
  const into = el.ownerDocument.createElement(tag);
  for (const a of Array.from(el.attributes)) if (a.name.startsWith("data-")) into.setAttribute(a.name, a.value);
  ("content" in into ? into.content : into).textContent = text;
  el.replaceWith(into);
}

/** The page as markup for the card's shadow tree, or null when it has to be shown in a frame. */
export function decisionPageFragment({ source, kit }: DecisionPage, theme: "light" | "dark"): string | null {
  const doc = new DOMParser().parseFromString(source, "text/html");
  const usesKit = !!doc.querySelector("style[data-decision-kit]");
  // What the publish route and the kit put in every page: here the app's own colours and the app's own kit stand in.
  doc.querySelectorAll("#cc-page-theme, [data-decision-kit], noscript").forEach((el) => el.remove());
  doc.querySelectorAll("script").forEach((el) => { if (el.textContent?.includes('getElementById("cc-page-theme")')) el.remove(); });
  // A diff's sources are text the kit reads, whatever markup that text holds.
  doc.querySelectorAll<HTMLTemplateElement>("dk-diff template").forEach((el) => replaceWithText(el, "template", el.content.textContent ?? ""));
  doc.querySelectorAll('dk-diff script[type="text/plain"]').forEach((el) => replaceWithText(el, "pre", el.textContent ?? ""));
  if (needsOwnDocument(doc)) return null;

  const css = Array.from(doc.querySelectorAll("style"), (el) => {
    el.remove();
    return scopePageCss(el.textContent ?? "", theme);
  }).join("\n");
  const as = (tag: string, from: Element, ...children: Node[]) => {
    const el = doc.createElement(tag);
    for (const a of Array.from(from.attributes)) el.setAttribute(a.name, a.value);
    el.append(...children);
    return el;
  };
  const page = as(PAGE_HTML, doc.documentElement, as(PAGE_BODY, doc.body, ...Array.from(doc.body.childNodes)));
  page.classList.add(PAGE_ROOT_CLASS, "dk-framed");
  page.setAttribute("data-codecast-theme", theme);

  const clean = new DOMParser().parseFromString(sanitizePageHtml(`<style>${css}</style>${page.outerHTML}`), "text/html");
  const slot = clean.createElement("slot");
  slot.name = ANSWER_SLOT;
  const position = clean.querySelector("[data-decision-answers], dk-answers");
  if (position) position.replaceChildren(slot);
  // The answers sit in the page's flow and stay the card's: they read in its type, not a canvas's.
  const base = `:host{font-family:inherit;line-height:inherit}:is(${PAGE_HTML},${PAGE_BODY}){display:block}`;
  return `<style>${base}${usesKit ? scopePageCss(kit.css, theme) + IN_CARD_CSS : ""}</style>${clean.head.innerHTML}` +
    `<div style="container:${PAGE_CONTAINER}/inline-size">${clean.body.innerHTML}${position ? "" : slot.outerHTML}</div>`;
}

const HELD_PAGES = 20;
const held = new Map<string, { loading: Promise<DecisionPage>; page?: DecisionPage }>();

/** The page at an address, fetched once: the address names its version, so what it held stays right. */
export function loadDecisionPage(url: string): Promise<DecisionPage> {
  const had = held.get(url);
  if (had) return had.loading;
  const loading = Promise.all([
    fetch(url, { referrerPolicy: "no-referrer" }).then((response) => {
      // The header is the publish route's word that this is the page, not a gate in front of it.
      if (!response.ok || !response.headers.get("X-Cast-Version")) throw new Error("Page unavailable");
      return response.text();
    }),
    loadDecisionKit(),
  ]).then(([source, kit]) => (entry.page = { source, kit }));
  const entry: { loading: Promise<DecisionPage>; page?: DecisionPage } = { loading };
  held.set(url, entry);
  loading.catch(() => held.delete(url));
  if (held.size > HELD_PAGES) held.delete(held.keys().next().value!);
  return loading;
}

/** The page if it is already here, so a card reopened (or prefetched) paints it at once. */
export const heldDecisionPage = (url: string | null): DecisionPage | undefined => (url ? held.get(url)?.page : undefined);
