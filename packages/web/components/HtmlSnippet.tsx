import { Suspense, useRef, useState, useMemo, type ReactNode } from "react";
import { lazy } from "../lib/lazyNamed";
import { sanitizeCanvasHtml } from "../lib/canvasSanitize";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { CodeBlock } from "./CodeBlock";
import { BlockFrame } from "./BlockFrame";
import { hasCharts, hydrateCharts } from "../lib/castChart";
import { closedPictureAddresses } from "@codecast/shared/contracts/closedPictures";
import { usePictureSignIn } from "../hooks/useClosedPicture";
import { closedPicturesDrawn } from "../lib/canvasClosedPictures";
import { hydrateClosedPictures } from "../lib/closedPictureDom";
import { webOrigin } from "../lib/closedPictures";
import { hydrateWidgets } from "../lib/castWidgets";
import { canvasBaseCss } from "../../shared/render/canvasBase";
import { isLiveCanvas } from "../../shared/render/isLiveCanvas";
import { canvasHrefToRoute } from "../lib/canvasLinks";
import { useRouter } from "next/navigation";
import { CANVAS_HOST_CLASS } from "../lib/quoteUnits";

// Inline visual canvas: what an agent draws in a ```cast-canvas block. It is
// drawn one of two ways, by what the markup holds:
//
//  - Static HTML/CSS/SVG is sanitized (lib/canvasSanitize.ts: no scripts, no
//    third-party loads) and put in a Shadow DOM here. Plain DOM nodes are cheap
//    in the virtualized message list, inherit the app's fonts and --sol-* tokens,
//    and keep the agent's <style> from leaking out.
//  - Markup with a script, or a whole HTML page with no closed picture, runs in a sandboxed frame (LiveCanvas), whose document
//    and the limits on it are built by shared/render/liveCanvas.ts.
//
// Security: conversations sync across a team, so both treat a canvas as untrusted.
const LiveCanvas = lazy(() => import("./LiveCanvas"));

// Injected into every shadow root: a scoped reset plus themed defaults. Inherited
// properties cross the boundary by themselves; color and accents are pinned to the
// live sol tokens, so unstyled content looks native and follows light and dark.
const SHADOW_BASE = canvasBaseCss(":host");

// Canvas metadata parsed from the sanitized markup: the header title (explicit
// data-canvas-title, else the first heading) and the wide hint
// (data-canvas-size="wide"), which relaxes the fullscreen width cap for
// dashboards and other broad layouts.
function extractMeta(html: string): { title: string | null; wide: boolean } {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const wide = !!doc.querySelector('[data-canvas-size="wide"]');
    const clip = (s: string) => (s.length > 80 ? s.slice(0, 79) + "…" : s);
    const explicit = doc.querySelector("[data-canvas-title]")?.getAttribute("data-canvas-title")?.trim();
    if (explicit) return { title: clip(explicit), wide };
    const heading = doc.querySelector("h1,h2,h3,h4,h5,h6")?.textContent?.trim();
    if (heading) return { title: clip(heading), wide };
    // Fall back to a short leading label (the uppercase eyebrow many canvases use).
    const lead = doc.body.firstElementChild?.firstElementChild;
    if (lead && lead.children.length === 0) {
      const t = lead.textContent?.trim();
      if (t && t.length <= 64) return { title: clip(t), wide };
    }
    return { title: null, wide };
  } catch {
    return { title: null, wide: false };
  }
}

// During an active turn the fenced block streams in token by token; debounce so we
// don't re-sanitize + reflow on every chunk. It settles shortly after the stream stops.
function useDebounced(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  const valueRef = useRef(value);
  valueRef.current = value;
  useWatchEffect(() => {
    const t = setTimeout(() => setSettled(valueRef.current), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** What a canvas element marked `data-press` or `data-change` hands its owner: the name, the element's other data-* values, and an input's value. */
export type CanvasEvent = { kind: "press" | "change"; name: string; data: Record<string, string>; value?: string };

/** Renders sanitized HTML into a Shadow DOM so its styles are encapsulated. `onEvent` makes it interactive: the markup carries no handlers, only names. `onDraw` runs our own code over the tree each time it is filled; `children` are the light elements its slots take. */
export function ShadowCanvas({ html, className = "", onEvent, onDraw, children }: { html: string; className?: string; onEvent?: (e: CanvasEvent) => void; onDraw?: (root: ShadowRoot) => void; children?: ReactNode }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<ShadowRoot | null>(null);
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  // A canvas is redrawn for a new sign-in only when it shows a closed picture.
  const hasClosed = useMemo(() => closedPictureAddresses(html, webOrigin()).length > 0, [html]);
  const signIn = usePictureSignIn();
  const server = hasClosed ? signIn.server : "";
  const jwt = hasClosed ? signIn.jwt : null;
  const pending = hasClosed && signIn.pending;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onDrawRef = useRef(onDraw);
  onDrawRef.current = onDraw;

  useWatchEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!rootRef.current) {
      rootRef.current = host.shadowRoot ?? host.attachShadow({ mode: "open" });
      // Links to codecast's own objects (conversations, tasks, docs, …)
      // navigate the SPA. The sanitizer forces target="_blank" on every canvas
      // anchor, which is right for external links but bounces our own deep
      // links out to a browser tab — in the desktop app, out of the app
      // entirely. Modified clicks keep the browser's new-tab default.
      rootRef.current.addEventListener("click", (e: Event) => {
        const me = e as MouseEvent;
        if (me.defaultPrevented || me.button !== 0 || me.metaKey || me.ctrlKey || me.shiftKey || me.altKey) return;
        const anchor = (me.target as Element | null)?.closest?.("a[href]");
        const href = anchor?.getAttribute("href");
        // A link to a part of this same content: the address bar's fragment never reaches into a shadow tree.
        if (href?.startsWith("#")) {
          me.preventDefault();
          rootRef.current?.getElementById(href.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
        const route = canvasHrefToRoute(href);
        if (route) {
          me.preventDefault();
          routerRef.current.push(route);
          return;
        }
        const pressed = (me.target as Element | null)?.closest?.("[data-press]") as HTMLElement | null;
        if (pressed && onEventRef.current) {
          me.preventDefault();
          const { press, ...data } = pressed.dataset;
          onEventRef.current({ kind: "press", name: press!, data: data as Record<string, string> });
        }
      });
      rootRef.current.addEventListener("change", (e: Event) => {
        const el = (e.target as Element | null)?.closest?.("[data-change]") as HTMLInputElement | null;
        if (!el || !onEventRef.current) return;
        const { change, ...data } = el.dataset;
        const value = el.type === "checkbox" ? String(el.checked) : el.value;
        onEventRef.current({ kind: "change", name: change!, data: data as Record<string, string>, value });
      });
    }
    const root = rootRef.current;
    root.innerHTML = `<style>${SHADOW_BASE}</style>${html}`;
    onDrawRef.current?.(root);
    // Widgets (tabs, sortable tables) get their behavior from OUR code — the
    // sanitized markup carries no handlers. Synchronous and cheap (querySelector
    // misses when the canvas has none).
    hydrateWidgets(root);
    // Charts (Observable Plot) hydrate after layout settles so we can size them to
    // the container; Plot is lazy-loaded, so it costs nothing unless a chart appears.
    const releasePictures = hydrateClosedPictures(root, { server, jwt, pending });
    if (hasCharts(root)) {
      const raf = requestAnimationFrame(() => {
        const width = (host.clientWidth || 600) - 24; // minus the p-3 padding
        void hydrateCharts(root, width);
      });
      return () => { cancelAnimationFrame(raf); releasePictures(); };
    }
    return releasePictures;
  }, [html, server, jwt, pending]);

  return <div className={className} style={{ contain: "layout paint", isolation: "isolate", position: "relative" }}><div ref={hostRef} className={CANVAS_HOST_CLASS}>{children}</div></div>;
}

// The fence language the canvas claims. Owned here so every markdown dispatcher
// (MarkdownRenderer + ConversationView's renderMarkdownPre) stays in sync without
// duplicating the conditional.
export const CANVAS_FENCE = "cast-canvas";

/** Whether a markdown body holds a canvas fence. A plain-text preview of such
 *  a body shows the canvas's raw HTML, so previews render it instead. */
export function hasCanvasFence(markdown: string): boolean {
  return markdown.includes("```" + CANVAS_FENCE);
}

/** Returns a rendered canvas for a cast-canvas fence, else null (caller falls back to CodeBlock). */
export function tryRenderCanvas(language: string | undefined, code: string, at?: number): ReactNode {
  if (language === CANVAS_FENCE && code) return <HtmlSnippet code={code} at={at} live />;
  return null;
}

// Codecast's own structured envelopes (teammate sends, skill blocks, …) start
// with a tag too, but have dedicated renderers upstream — never treat them as
// an HTML document. Hyphenated custom tags (session-message, system-reminder,
// command-name) are already rejected by the tag regex below.
const NON_HTML_ENVELOPES = /^<(skill|context|image)\b/i;

/**
 * A message whose ENTIRE body is raw HTML (an agent or user emitted a
 * document/fragment without the cast-canvas fence). The markdown pipeline
 * escapes raw tags, so these read as garbled source unless rendered.
 */
export function looksLikeHtml(content: string): boolean {
  const t = content.trim();
  if (t.length < 12 || t[0] !== "<" || !t.endsWith(">")) return false;
  if (NON_HTML_ENVELOPES.test(t)) return false;
  // Opening doctype or a plain (non-hyphenated) tag name.
  if (!/^<(!doctype\s|[a-z][a-z0-9]*[\s/>])/i.test(t)) return false;
  if (typeof DOMParser === "undefined") return false;
  try {
    const doc = new DOMParser().parseFromString(t, "text/html");
    return (doc.body?.children.length ?? 0) > 0;
  } catch {
    return false;
  }
}

/** Renders an all-HTML message body as a sanitized canvas, else null (caller falls back to markdown/plain text). */
export function tryRenderHtmlMessage(content: string): ReactNode {
  return looksLikeHtml(content) ? <HtmlSnippet code={content} /> : null;
}

/** `live` lets the code run its scripts: a canvas an agent wrote as one, never a message that merely is HTML. `at` is
 *  where the block starts in its message, which tells apart two canvases with the same code. */
export function HtmlSnippet({ code, live = false, at }: { code: string; live?: boolean; at?: number }) {
  const debounced = useDebounced(code, 150);
  const clean = useMemo(() => sanitizeCanvasHtml(debounced), [debounced]);
  const { title, wide } = useMemo(() => extractMeta(clean), [clean]);
  const runs = useMemo(() => live && isLiveCanvas(debounced, closedPicturesDrawn), [live, debounced]);
  if (!code.trim()) return null;
  return (
    <BlockFrame
      title={title}
      source={<CodeBlock code={code} language="html" />}
      copyText={code}
      copyLabel="Copy HTML"
      wide={wide}
      bare
      measureKey={debounced}
      fullscreen={() => <ShadowCanvas html={clean} className="w-full" />}
    >
      {runs
        ? (closeFullscreen) => <div><Suspense fallback={<div className="h-[320px]" />}><LiveCanvas key={debounced} code={debounced} title={title} at={at} wide={wide} closeFullscreen={closeFullscreen} /></Suspense></div>
        : <ShadowCanvas html={clean} className="w-full" />}
    </BlockFrame>
  );
}
