// Mounts what the app mounts at an address: the whole app (src/App), or a public page alone (src/shareBoot).
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { ConvexProvider } from "convex/react";
import { App } from "../../src/App";
import SharedChange from "../../app/share/change/[token]/page";
import { docsShotsConvex } from "../../lib/docsShots/flag";
import { holdTextareaTextNodes } from "../../lib/holdTextareaTextNode";
import { copyChipsAsRefs } from "../../lib/copyRefs";
import { openPath, samplePath } from "./realm";

/** The window the router reads: this one, with the sample's address and history (./realm). */
const sampleWindow = new Proxy(window, {
  get: (w, key) => {
    if (key === "location") return globalThis.__sampleLocation;
    if (key === "history") return globalThis.__sampleHistory;
    if (key === "document") return new Proxy(document, { get: (d, k) => { if (k === "defaultView") return sampleWindow; const v = Reflect.get(d, k, d); return typeof v === "function" ? v.bind(d) : v; } });
    const v = Reflect.get(w, key, w);
    return typeof v === "function" ? v.bind(w) : v;
  },
}) as Window;

/** A link the router leaves to the browser (a new tab, a plain anchor) opens here, or not at all when it leads out. */
function keepLinksInside() {
  document.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest?.("a[href]");
    const href = a?.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    const plain = !e.metaKey && !e.ctrlKey && !e.shiftKey && a!.getAttribute("target") !== "_blank";
    if (plain && e.defaultPrevented) return;
    e.preventDefault();
    if (!plain) e.stopPropagation();
    if (href.startsWith("/")) openPath(href);
  }, false);
  window.open = (url) => { if (typeof url === "string" && url.startsWith("/")) openPath(url); return null; };
}

export function mountSample() {
  holdTextareaTextNodes();
  copyChipsAsRefs();
  keepLinksInside();
  const page = samplePath().startsWith("/share/")
    ? <ConvexProvider client={docsShotsConvex()}><Routes><Route path="share/change/:token" element={<SharedChange />} /></Routes></ConvexProvider>
    : <App />;
  createRoot(document.getElementById("root")!).render(<BrowserRouter window={sampleWindow}>{page}</BrowserRouter>);
}
