// Published pages kept on this machine, so a page linked to a session opens
// from local bytes. The browser's own copy cannot do this: it ends within six
// minutes (infra/artifact-edge), whatever is done to renew it.
//
// One body per page version, for public pages only, drawn as the frame's own
// document (srcdoc). What a reader may see is never decided here: a body is
// read only once the server has confirmed the page is open (pageConfirmed), and
// goes as soon as any feed says otherwise. The server marks the pages that draw the
// same away from their address (PAGE_KEEPS_META); any other is remembered as
// an empty body, and framed where it is served.

import { mendDecisionKit } from "../../shared/render/pageTheme";
import { PAGE_KEEPS_META } from "../../shared/contracts/pageEdge";
import { forgetConfirmed, isPageConfirmed, keepableVersion, whenPagesClose } from "./pageConfirmed";
import { canvasPageUrl, pageFrameSrc } from "./publishedPageUrls";

type Row = Parameters<typeof keepableVersion>[0] & object;

const CACHE = "codecast:pages:v1";
const MAX_KEPT = 2000;
const HELD = 12;
const PARALLEL = 3;
const RETRY_MS = 300_000;
// What a page bakes in besides its content (its author, its sharing) can change without a new version.
const REFRESH_MS = 24 * 3600_000;
const KEPT_AT = "X-Kept-At";

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** The page's own sandbox, as its response declares it. Never allow-same-origin: a srcdoc's origin would then be
 *  codecast itself. A frame around it can only narrow this. */
export const KEPT_PAGE_SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock";

// One piece of a page's markup at a time: a comment, an element whose content is text (a script, a style), or a tag
// with its quoted attributes. What a script string or an attribute holds is never taken for the page's own markup.
const ATTRS = `(?:[^>=]|=(?!\\s*["'])|=\\s*"[^"]*"|=\\s*'[^']*')*`;
const MARKUP = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|<(script|style|textarea|title|noscript|iframe|xmp|noembed|noframes)\\b${ATTRS}>[\\s\\S]*?(?:</\\1\\s*>|$)|<[a-z]${ATTRS}>`, "gi");
// Text faces only: an icon sheet also holds the class that turns a name into its icon.
const FONTS = `https://fonts\\.googleapis\\.com/(?!icon)(?![^"')\\s>]*Material)`;
const FONT_IMPORT = new RegExp(`@import\\s+(?:url\\(\\s*)?(["']?)(${FONTS}[^"')\\s]+)\\1\\s*\\)?\\s*;`, "gi");
const FONT_LINK = new RegExp(`^<link\\b(?=[^>]*\\bstylesheet\\b)(?=[^>]*${FONTS})(?![^>]*\\b(?:media|onload)\\s*=)`, "i");
// Applied once it is here: a print sheet never holds back the first paint.
const LATER = `media="print" onload="this.media='all'"`;
// document.fonts.ready also waits for the late sheets, so a page that measures or draws text by it still has its faces.
const FONTS_READY = `<script>(function(){var F=document.fonts,P=window.FontFaceSet&&Object.getOwnPropertyDescriptor(FontFaceSet.prototype,"ready");if(!F||!P)return;var late=new Promise(function(ok){document.addEventListener("DOMContentLoaded",function(){Promise.all([].map.call(document.querySelectorAll('link[media="print"][href^="https://fonts.googleapis.com/"]'),function(l){return new Promise(function(d){l.addEventListener("load",d);l.addEventListener("error",d)})})).then(ok)})}).then(function(){document.body&&document.body.offsetWidth;return P.get.call(F)});Object.defineProperty(F,"ready",{configurable:true,get:function(){return late}})})()</script>`;
// A page that asks for a face by name, or whose own policy may forbid the handler above, keeps its sheets as they are.
const FONTS_STAY = /document\.fonts\.(?:load|check)|content-security-policy/i;

/** A page's Google Fonts, loaded behind its first paint: the browser draws nothing until a stylesheet answers, which
 *  is the one wait left in a page read from disk. */
function fontsLater(body: string): { page: string; links: string } {
  if (FONTS_STAY.test(body)) return { page: body, links: "" };
  const sheets = new Set<string>();
  const page = body.replace(MARKUP, (piece: string, element?: string) => {
    if (element?.toLowerCase() === "style") {
      return piece.replace(FONT_IMPORT, (_all, _quote, url: string) => {
        sheets.add(url);
        return "";
      });
    }
    return element ? piece : piece.replace(FONT_LINK, `<link ${LATER}`);
  });
  if (page === body) return { page, links: "" };
  return { page, links: FONTS_READY + [...sheets].map((url) => `<link rel="stylesheet" href="${attr(url)}" ${LATER}>`).join("") };
}

/** A kept page says this once its content is in place. Not every page reports a height, and its load event also
 *  waits for the fonts. */
export const PAGE_DRAWN_MESSAGE = "codecast:drawn";
const DRAWN = `<script>addEventListener("DOMContentLoaded",function(){parent.postMessage({type:"${PAGE_DRAWN_MESSAGE}"},"*")})</script>`;

// Ours, around the page: passes messages between it and the app, each only to the other.
const RELAY = `addEventListener("message",function(e){var f=document.querySelector("iframe");if(!f)return;if(e.source===f.contentWindow)parent.postMessage(e.data,"*");else if(e.source===parent)f.contentWindow.postMessage(e.data,"*");});`;

/**
 * A kept body as a document for a frame's srcdoc. The page finds its files, links and theme at the address it is
 * served from, through a base. A srcdoc without a base falls back to the address of the document around it, and a
 * page can remove its own, so what is around it is a document of ours whose base is that same served address: a
 * page never reads which codecast page shows it.
 */
export function keptDocument(body: string, src: string): string {
  const head = `<meta name="referrer" content="no-referrer"><base data-codecast-kept href="${attr(src)}">`;
  // First in the document, where no markup of the page's can swallow it; the parser opens the head for it.
  const doctype = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(body)?.[0] ?? "";
  const { page: rest, links } = fontsLater(mendDecisionKit(body.slice(doctype.length)));
  const page = doctype + head + DRAWN + links + rest;
  return `<!doctype html><html><head><meta charset="utf-8">${head}<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style></head><body><script>${RELAY}</script><iframe sandbox="${KEPT_PAGE_SANDBOX}" referrerpolicy="no-referrer" srcdoc="${attr(page)}"></iframe></body></html>`;
}

const supported = () => typeof caches !== "undefined";
const held = new Map<string, string>();
const failed = new Map<string, number>();
const fetching = new Map<string, Promise<void>>();

function hold(url: string, body: string) {
  held.delete(url);
  held.set(url, body);
  if (held.size > HELD) held.delete(held.keys().next().value!);
}

function fetchBody(url: string, version: number, signal?: AbortSignal): Promise<void> {
  const running = fetching.get(url);
  if (running) return running;
  const run = (async () => {
    try {
      const timeout = AbortSignal.timeout(20_000);
      const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", priority: "low", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      // The header names the version delivered: a gate has none, and a page republished meanwhile has another.
      if (!res.ok || res.headers.get("X-Cast-Version") !== String(version)) throw new Error("Page unavailable");
      const text = await res.text();
      if (signal?.aborted) return;
      const body = text.includes(PAGE_KEEPS_META) ? text : "";
      const cache = await caches.open(CACHE);
      await cache.put(url, new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", [KEPT_AT]: String(Date.now()) } }));
      failed.delete(url);
    } catch {
      failed.set(url, Date.now());
    } finally {
      fetching.delete(url);
    }
  })();
  fetching.set(url, run);
  return run;
}

/** The body if it is already in memory, for a page the server has confirmed. */
export const heldPageBody = (slug: string, version: number): string | undefined =>
  isPageConfirmed(slug) ? held.get(canvasPageUrl(slug, version)) : undefined;

/** The kept body of a page version, or null when it has to be framed. A page opened without one is kept for next time. */
export async function loadPageBody(slug: string, version: number): Promise<string | null> {
  if (!supported()) return null;
  const url = canvasPageUrl(slug, version);
  try {
    const hit = await (await caches.open(CACHE)).match(url);
    if (!hit) {
      void fetchBody(url, version);
      return null;
    }
    if (Date.now() - Number(hit.headers.get(KEPT_AT)) > REFRESH_MS) void fetchBody(url, version);
    const body = await hit.text();
    if (body) hold(url, body);
    return body || null;
  } catch {
    return null;
  }
}

export const canKeepPages = supported;

whenPagesClose((slugs) => {
  if (!supported()) return;
  const pages = new Set(slugs.map(pageFrameSrc));
  const closed = (url: string) => pages.has(url.split("?")[0]!);
  for (const url of [...held.keys()]) if (closed(url)) held.delete(url);
  void (async () => {
    const cache = await caches.open(CACHE);
    // One on its way lands first, so it goes too.
    await Promise.all([...fetching].filter(([url]) => closed(url)).map(([, run]) => run));
    for (const { url } of await cache.keys()) if (closed(url)) await cache.delete(url);
  })().catch(() => {});
});

/** Keeps the pages it is given: fetches the ones not here, and drops a page that closed or moved to a new version. */
export function pageKeeper() {
  const stopped = new AbortController();
  let pending: Array<{ url: string; version: number }> = [];
  let active = 0;
  let running = false;
  let next: Row[] | null = null;

  function pump() {
    while (active < PARALLEL && pending.length && !stopped.signal.aborted) {
      const { url, version } = pending.shift()!;
      active++;
      void fetchBody(url, version, stopped.signal).finally(() => { active--; pump(); });
    }
  }

  async function pass(rows: Row[]) {
    const cache = await caches.open(CACHE);
    const keys = (await cache.keys()).map((r) => r.url);
    const here = new Set(keys);
    const wanted = new Map<string, number>();
    const current = new Map<string, string | undefined>();
    for (const row of rows) {
      const version = keepableVersion(row);
      const url = version ? canvasPageUrl(row.slug, version) : undefined;
      current.set(pageFrameSrc(row.slug), url);
      if (url) wanted.set(url, version!);
    }
    const stale = keys.filter((url) => {
      const page = url.split("?")[0]!;
      return current.has(page) && current.get(page) !== url;
    });
    const over = keys.filter((url) => !wanted.has(url)).slice(0, Math.max(0, keys.length - MAX_KEPT));
    for (const url of new Set([...stale, ...over])) {
      held.delete(url);
      await cache.delete(url);
    }
    const now = Date.now();
    pending = [...wanted].filter(([url]) => !here.has(url) && !fetching.has(url) && now - (failed.get(url) ?? 0) > RETRY_MS).map(([url, version]) => ({ url, version }));
    pump();
  }

  return {
    async update(rows: Row[]) {
      if (!supported()) return;
      next = rows;
      if (running) return;
      running = true;
      try {
        while (next && !stopped.signal.aborted) {
          const now = next;
          next = null;
          await pass(now);
        }
      } catch {
        // No storage: pages are framed where they are served.
      } finally {
        running = false;
      }
    },
    stop() { stopped.abort(); pending = []; },
  };
}

/** Signing out leaves nothing readable behind. */
export async function dropKeptPages(): Promise<void> {
  held.clear();
  forgetConfirmed();
  if (supported()) await caches.delete(CACHE);
}
