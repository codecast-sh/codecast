import { useLayoutEffect, useRef } from "react";
import { ArrowUpRight, X } from "lucide-react";
import { useT } from "../hooks/useI18n";
import { CANVAS_LINK_SETTLE_MS, canvasLinkShown } from "../../shared/render/canvasLink";

/** An address a canvas asked for, when it did, and where the canvas stands on screen. */
export type AskedLink = { href: string; at: number; center: number; bottom: number };

/** Shows where a canvas wants to go and opens it only when pressed (shared/render/canvasLink.ts). It stands in the
 *  browser's top layer, over the canvas, which cannot draw there, and over a fullscreen one too. */
export function CanvasLinkBar({ asked, onOpen, onClose }: { asked: AskedLink; onOpen: (href: string) => void; onClose: () => void }) {
  const t = useT();
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { bar.current?.showPopover?.(); }, []);
  const shown = canvasLinkShown(asked.href);
  if (!shown) return null;
  return (
    <div
      ref={bar}
      popover="manual"
      data-canvas-link=""
      className="fixed m-0 max-w-[min(32rem,calc(100vw-2rem))] items-center gap-1 rounded-lg border border-sol-border/60 bg-sol-bg-alt p-1 text-sol-text shadow-lg"
      style={{ display: "flex", inset: `auto auto ${asked.bottom}px clamp(1rem, ${asked.center}px, calc(100vw - 1rem))`, transform: "translateX(-50%)" }}
    >
      <button
        type="button"
        title={t("Open")}
        onClick={() => { if (performance.now() - asked.at >= CANVAS_LINK_SETTLE_MS) onOpen(asked.href); }}
        className="flex min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-sol-bg-highlight"
      >
        <ArrowUpRight size={14} className="shrink-0 text-sol-blue" aria-hidden />
        <span className="min-w-0">
          <span className="block break-all font-medium">{shown.site}</span>
          {shown.rest && <span className="block truncate text-sol-text-muted">{shown.rest}</span>}
        </span>
      </button>
      <button type="button" title={t("Close")} onClick={onClose} className="shrink-0 rounded p-1 text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text">
        <X size={14} />
      </button>
    </div>
  );
}
