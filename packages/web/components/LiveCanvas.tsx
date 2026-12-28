import { useCallback, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useClosedPictures } from "../hooks/useClosedPicture";
import { useEventListener } from "../hooks/useEventListener";
import { liveTokens, useFrameTheme } from "../hooks/useFrameTheme";
import { useOnScreen } from "../hooks/useOnScreen";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { closedPicturesDrawn, fillClosedPictures } from "../lib/canvasClosedPictures";
import { canvasHrefToRoute } from "../lib/canvasLinks";
import type { ClosedPicture } from "../lib/closedPictures";
import type { PageHeight } from "../lib/pageFramePool";
import { getTrustedImageOrigins } from "../lib/trustedImageOrigins";
import { buildLiveCanvas, CANVAS_FOCUS_MESSAGE, CANVAS_LINK_MESSAGE } from "../../shared/render/liveCanvas";
import { PAGE_ESCAPE_MESSAGE, PAGE_HEIGHT_MESSAGE } from "../../shared/render/pageTheme";
import { PooledFrame } from "./PooledFrame";

const FIRST_HEIGHT = 420;
const MAX_HEIGHT = 6000;

// The height each canvas last settled at, so a row scrolled back into the
// virtualized transcript mounts at its real size and nothing under it jumps.
const heights = new Map<string, number>();

/** A frame of ours cannot open a blob the app made, so a closed picture goes in as its bytes. Null while any is still loading. */
function usePictureBytes(code: string, wanted: boolean): string | null {
  const tokens = useMemo(() => (wanted ? closedPicturesDrawn(code) : []), [code, wanted]);
  const pictures = useClosedPictures(tokens);
  const [bytes, setBytes] = useState<Record<string, string>>({});
  const urls = pictures.map((p) => (p.state === "ready" ? p.url : "")).join(" ");
  useWatchEffect(() => {
    let current = true;
    for (const url of urls.split(" ").filter(Boolean)) {
      void fetch(url).then((r) => r.blob()).then((blob) => {
        const reader = new FileReader();
        reader.onload = () => { if (current) setBytes((b) => ({ ...b, [url]: String(reader.result) })); };
        reader.readAsDataURL(blob);
      }).catch(() => { if (current) setBytes((b) => ({ ...b, [url]: "data:," })); });
    }
    return () => { current = false; };
  }, [urls]);
  if (!tokens.length) return code;
  if (pictures.some((p) => p.state === "loading" || (p.state === "ready" && !bytes[p.url]))) return null;
  const drawn = pictures.map((p): ClosedPicture => (p.state === "ready" ? { ...p, url: bytes[p.url]! } : p));
  return fillClosedPictures(code, tokens, drawn, { surface: "#8882", text: "#888" });
}

/** A canvas that runs its own script, in a sandboxed frame (shared/render/liveCanvas.ts). It starts when it comes near
 *  the screen and is kept running for a while after it scrolls away, so coming back finds it as it was left. `fill`
 *  gives it at least the height of the window. Keyed by `code` by its parent. */
export default function LiveCanvas({ code, title, fill = false, onEscape }: { code: string; title: string | null; fill?: boolean; onEscape?: () => void }) {
  const [near, watch] = useOnScreen();
  const drawn = usePictureBytes(code, near);
  const router = useRouter();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { theme, onLoad } = useFrameTheme(frameRef, { blend: true });
  const themeRef = useRef(theme);
  themeRef.current = theme;
  // Built once: a later theme arrives as a message, since a new document would start the canvas over.
  const doc = useMemo(
    () => (drawn === null || !near ? null : buildLiveCanvas(drawn, { tokens: liveTokens(), theme: themeRef.current, imageOrigins: [...getTrustedImageOrigins()] })),
    [drawn, near],
  );

  const [height, setHeight] = useState(() => heights.get(code) ?? FIRST_HEIGHT);
  const take = useCallback((h: PageHeight) => {
    if (!Number.isFinite(h.height) || h.height < 1) return;
    const next = Math.min(MAX_HEIGHT, Math.round(h.height));
    if (!fill) heights.set(code, next);
    setHeight(next);
  }, [code, fill]);

  useEventListener("message", (e: MessageEvent) => {
    const frame = frameRef.current;
    if (!frame || e.source !== frame.contentWindow || !e.data || typeof e.data !== "object") return;
    const m = e.data as { type?: unknown; height?: unknown; href?: unknown; pressed?: unknown };
    if (m.type === PAGE_HEIGHT_MESSAGE && typeof m.height === "number") take({ height: m.height, preferred: null });
    else if (m.type === PAGE_ESCAPE_MESSAGE) onEscape?.();
    // The frame's outer page, which is ours, passes a link on only for a press inside it.
    else if (m.type === CANVAS_LINK_MESSAGE && typeof m.href === "string") {
      const route = canvasHrefToRoute(m.href);
      if (route) router.push(route);
      else if (/^(https?:|mailto:|tel:)/i.test(m.href)) window.open(m.href, "_blank", "noopener,noreferrer");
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
    <div
      ref={watch}
      data-live-canvas=""
      // The frame's document paints no backdrop only while both sides name the same scheme.
      style={{ colorScheme: "light", height: fill ? `max(${height}px, calc(100vh - 64px))` : height }}
    >
      {doc && <PooledFrame key={doc} content={{ srcDoc: doc }} poolKey={`canvas${fill ? ":full" : ""}:${code}`} title={title ?? "Canvas"} frameRef={frameRef} onLoad={onLoad} onHeight={take} />}
    </div>
  );
}
