import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { useEventListener } from "../hooks/useEventListener";
import { liveTokens, useFrameTheme } from "../hooks/useFrameTheme";
import { useOnScreen } from "../hooks/useOnScreen";
import { coverClosedPictures } from "../lib/canvasClosedPictures";
import { keepHeight, keptHeight } from "../lib/canvasHeights";
import { canvasHrefToRoute } from "../lib/canvasLinks";
import type { PageHeight } from "../lib/pageFramePool";
import { getTrustedImageOrigins } from "../lib/trustedImageOrigins";
import { buildLiveCanvas, CANVAS_FOCUS_MESSAGE, CANVAS_LINK_MESSAGE } from "../../shared/render/liveCanvas";
import { canvasLinkShown } from "../../shared/render/canvasLink";
import { PAGE_ESCAPE_MESSAGE, PAGE_HEIGHT_MESSAGE } from "../../shared/render/pageTheme";
import { MessageIdentity } from "../lib/conversationBlockContexts";
import { CanvasLinkBar, type AskedLink } from "./CanvasLinkBar";
import { PooledFrame } from "./PooledFrame";

const FIRST_HEIGHT = 420;
const MAX_HEIGHT = 6000;

// Fullscreen lifts the canvas into the browser's top layer, over the block's
// fullscreen view and under its header. The frame stays where it is in the
// page, so the canvas keeps running: moved or drawn again, it would start over.
// It keeps the colours of that place too, so it brings their backdrop: the view
// under it hangs off the body, which can wear another theme.
const LIFTED: CSSProperties = { position: "fixed", inset: "64px 0 0", width: "auto", height: "auto", maxWidth: "none", maxHeight: "none", margin: 0, padding: "0 32px 32px", border: 0, overflow: "auto", background: "var(--sol-bg)" };

/** A canvas that runs its own script, in a sandboxed frame (shared/render/liveCanvas.ts). It starts when it comes near
 *  the screen and is kept running for a while after it scrolls away, so coming back finds it as it was left. `closeFullscreen`
 *  is set while it shows fullscreen, `wide` lets it run the width of the screen there. Keyed by `code` by its parent. `at` is where its block starts
 *  in the message: a running canvas comes back only to the block it was left in, never to another one with the same
 *  code, and where the message is not known it is not kept. */
export default function LiveCanvas({ code, title, at, wide = false, closeFullscreen = null }: { code: string; title: string | null; at?: number; wide?: boolean; closeFullscreen?: (() => void) | null }) {
  const message = useContext(MessageIdentity);
  const poolKey = message && !message.live && at !== undefined ? `canvas:${message.conversationId}:${message.messageId}:${at}:${code}` : null;
  const full = !!closeFullscreen;
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (full) stage.current?.showPopover?.(); }, [full]);
  const [near, watch] = useOnScreen();
  const router = useRouter();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { theme, onLoad } = useFrameTheme(frameRef, { blend: true, inPlace: true });
  const themeRef = useRef(theme);
  themeRef.current = theme;
  // Built once: a later theme arrives as a message, since a new document would start the canvas over.
  const doc = useMemo(
    () => (near ? buildLiveCanvas(coverClosedPictures(code, { surface: "#8882", text: "#888" }), { tokens: liveTokens(stage.current), theme: themeRef.current, imageOrigins: [...getTrustedImageOrigins()] }) : null),
    [code, near],
  );

  const [height, setHeight] = useState(() => keptHeight(code) ?? FIRST_HEIGHT);
  // Its height at the width of the screen. The inline one holds its place in the thread meanwhile.
  const [fullHeight, setFullHeight] = useState(0);
  const take = useCallback((h: PageHeight) => {
    if (!Number.isFinite(h.height) || h.height < 1) return;
    const next = Math.min(MAX_HEIGHT, Math.round(h.height));
    if (full) return setFullHeight(next);
    keepHeight(code, next);
    setHeight(next);
  }, [code, full]);

  const [asked, setAsked] = useState<AskedLink | null>(null);
  const open = (href: string) => {
    setAsked(null);
    const route = canvasHrefToRoute(href);
    if (route) router.push(route);
    else window.open(href, "_blank", "noopener,noreferrer");
  };

  useEventListener("message", (e: MessageEvent) => {
    const frame = frameRef.current;
    if (!frame || e.source !== frame.contentWindow || !e.data || typeof e.data !== "object") return;
    const m = e.data as { type?: unknown; height?: unknown; href?: unknown; pressed?: unknown };
    if (m.type === PAGE_HEIGHT_MESSAGE && typeof m.height === "number") take({ height: m.height, preferred: null });
    else if (m.type === PAGE_ESCAPE_MESSAGE) closeFullscreen?.();
    // Only shown: the canvas's script picks the address, and any press in it lets it ask.
    else if (m.type === CANVAS_LINK_MESSAGE && typeof m.href === "string" && URL.canParse(m.href, window.location.origin)) {
      const { href } = new URL(m.href, window.location.origin);
      if (!canvasLinkShown(href)) return;
      const box = frame.getBoundingClientRect();
      const at = { href, at: performance.now(), center: box.left + box.width / 2, bottom: Math.max(0, window.innerHeight - box.bottom) + 12 };
      setAsked((was) => (was?.href === href ? was : at));
    } else if (m.type === CANVAS_FOCUS_MESSAGE && m.pressed === false && document.activeElement === frame) {
      frame.blur();
      if (lastFocus.current?.isConnected) lastFocus.current.focus({ preventScroll: true });
    }
  });

  // A script can call focus() whenever it likes, which would take the reader's
  // keys out of the composer mid-word. Focus stays here only when a press in
  // the canvas or the Tab key brought it.
  const lastFocus = useRef<HTMLElement | null>(null);
  const tabbed = useRef(false);
  useEventListener("focusout", (e: FocusEvent) => { if (e.target !== frameRef.current) lastFocus.current = e.target as HTMLElement; });
  useEventListener("keydown", (e: KeyboardEvent) => { tabbed.current = e.key === "Tab"; });
  useEventListener("blur", () => {
    const frame = frameRef.current;
    if (frame && document.activeElement === frame && !tabbed.current) frame.contentWindow?.postMessage({ type: CANVAS_FOCUS_MESSAGE }, "*");
    tabbed.current = false;
  });

  return (
    // The frame's document paints no backdrop only while both sides name the same scheme.
    <div ref={watch} data-live-canvas="" style={{ colorScheme: "light", height }}>
      <div ref={stage} popover={full ? "manual" : undefined} style={full ? LIFTED : { height: "100%" }}>
        <div style={full ? { height: `max(${fullHeight}px, 100%)`, maxWidth: wide ? undefined : "64rem", margin: "0 auto" } : { height: "100%" }}>
          {doc && <PooledFrame key={doc} content={{ srcDoc: doc }} poolKey={poolKey} title={title ?? "Canvas"} frameRef={frameRef} onLoad={onLoad} onHeight={take} />}
        </div>
        {asked && <CanvasLinkBar asked={asked} onOpen={open} onClose={() => setAsked(null)} />}
      </div>
    </div>
  );
}
