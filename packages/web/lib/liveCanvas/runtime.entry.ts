// The first script in a live canvas's document (packages/shared/render/liveCanvas.ts),
// bundled to a string by scripts/build-canvas-runtime.mjs. It closes what the
// page's policy cannot, fills in what a sandboxed page lacks, and gives the
// canvas the same tabs and sortable tables a static one has.

import { writeDefused } from "../../../shared/render/shadowTemplates";
import { hydrateWidgets } from "../castWidgets";

const LINK = "codecast:canvas-link";
const TIED = "codecast:canvas-tied";
const host = window.parent;
const pin = (target: object, name: string, value: unknown) => {
  try { Object.defineProperty(target, name, { value, writable: false, configurable: false }); } catch { /* not in this browser */ }
};

// WebRTC reaches any address whatever connect-src says. A child frame would
// bring a fresh window with its own copy, so none may be added, in the page or
// in a shadow root.
for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"]) pin(window, name, undefined);
const FRAMES = "iframe,frame,object,embed,fencedframe";
const drop = (node: Node) => {
  if (!(node instanceof Element)) return;
  if (node.matches(FRAMES)) node.remove();
  else for (const el of node.querySelectorAll(FRAMES)) el.remove();
};
const guard = (root: Node) => new MutationObserver((records) => {
  for (const r of records) r.addedNodes.forEach(drop);
}).observe(root, { childList: true, subtree: true });
guard(document);
const attachShadow = Element.prototype.attachShadow;
pin(Element.prototype, "attachShadow", function (this: Element, init: ShadowRootInit) {
  const root = attachShadow.call(this, init);
  guard(root);
  return root;
});
for (const target of [Element.prototype, ShadowRoot.prototype, Document] as object[]) {
  for (const name of Object.getOwnPropertyNames(target)) if (/HTMLUnsafe$/.test(name)) pin(target, name, undefined);
}
const written = writeDefused(document.write.bind(document));
for (const [name, end] of [["write", ""], ["writeln", "\n"]] as const) pin(Document.prototype, name, (...parts: string[]) => written(parts.join("") + end));

// Storage throws in a sandboxed page, and libraries touch it on load. It lasts as long as the canvas does.
for (const name of ["localStorage", "sessionStorage"]) {
  const kept = new Map<string, string>();
  pin(window, name, {
    getItem: (k: string) => kept.get(String(k)) ?? null,
    setItem: (k: string, v: string) => void kept.set(String(k), String(v)),
    removeItem: (k: string) => void kept.delete(String(k)),
    clear: () => kept.clear(),
    key: (i: number) => [...kept.keys()][i] ?? null,
    get length() { return kept.size; },
  });
}

const openLink = (href: string) => host.postMessage({ type: LINK, href }, "*");
window.open = (url) => { if (url) openLink(String(url)); return null; };
document.addEventListener("click", (e) => {
  const anchor = (e.composedPath()[0] as Element | undefined)?.closest?.("a");
  const href = anchor?.getAttribute("href") ?? anchor?.getAttribute("xlink:href");
  if (!href || e.defaultPrevented) return;
  e.preventDefault();
  if (href.startsWith("#")) document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ behavior: "smooth" });
  else openLink(href);
});

// A reader scrolling the conversation passes over canvases, and one that zooms
// on the wheel would stop them there. It hears the wheel only once pressed
// (which focuses it); a pinch, which arrives as ctrl and wheel, always.
window.addEventListener("wheel", (e) => { if (!e.ctrlKey && !document.hasFocus()) e.stopImmediatePropagation(); }, { capture: true, passive: true });

// A canvas that fails says so where it would have drawn. The first failure is the one that explains the rest.
let failed = false;
const fail = (message: string) => {
  if (failed) return;
  failed = true;
  const show = () => {
    const note = document.createElement("pre");
    note.className = "cc-canvas-error";
    note.textContent = message;
    document.body.append(note);
  };
  if (document.body) show();
  else document.addEventListener("DOMContentLoaded", show);
};
window.addEventListener("error", (e) => {
  const el = e.target;
  if (el instanceof HTMLScriptElement) fail(`Could not load ${el.src || "a module this canvas imports"}`);
  // A resize observer's loop notice is a browser's bookkeeping, not a failure.
  else if (e.message && !/ResizeObserver loop/.test(e.message)) fail(e.message);
}, true);
window.addEventListener("unhandledrejection", (e) => fail(String((e.reason as Error | null)?.message ?? e.reason)));

document.addEventListener("DOMContentLoaded", () => {
  hydrateWidgets(document);
  // A body that grows by exactly what its window grew is laid out in vh, and a
  // frame that followed it would grow forever.
  let body = 0, width = innerWidth, tall = innerHeight;
  const measure = () => {
    const now = document.body.getBoundingClientRect().height;
    const grew = innerHeight - tall;
    if (innerWidth === width && grew > 0 && Math.abs(now - body - grew) <= 1) host.postMessage({ type: TIED }, "*");
    body = now;
    width = innerWidth;
    tall = innerHeight;
  };
  new ResizeObserver(measure).observe(document.body);
  window.addEventListener("resize", measure, true);
});
