"use client";

import { useCallback, useMemo, useRef, useState, type SyntheticEvent, type TouchEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { designFrames, designOptionName, designOptions, isTallShot, type DesignFrame } from "@codecast/shared/contracts/designCard";
import { usePageInfo } from "../../hooks/usePageInfo";
import { usePanZoom } from "../../hooks/usePanZoom";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { pageEmbedSrc } from "../../lib/publishedPageUrls";
import { frameAttributes } from "../../lib/pageFramePool";
import { PictureImg } from "../ClosedPicture";
import { PageNote } from "../PublishedPageEmbed";
import { useTheme } from "../ThemeProvider";
import type { DesignDecision, DesignPick } from "./DesignStage";

// A design at full size. Arrows and labels step through the pictures with the
// same screen of each version in turn (designFrames), so what changes is the
// version and the eye stays put. A version with a page is also usable here:
// Picture and Try it swap in place, and a page opened once stays mounted, so
// going to another version and back keeps what was done in it.

const isolate = { onClick: stop, onWheel: stop, onPointerDown: stop, onKeyDown: stop };
function stop(e: SyntheticEvent) { e.stopPropagation(); }

export function DesignViewer({ decision, start, pick, chosen, onClose }: {
  decision: DesignDecision;
  start: { option: number | null; nth: number; live: boolean };
  pick?: DesignPick;
  chosen?: ReadonlySet<number>;
  onClose: () => void;
}) {
  const t = useT();
  const frames = useMemo(() => designFrames(decision), [decision]);
  const [at, setAt] = useState(() => Math.max(0, frames.findIndex((f) => f.option === start.option && f.nth === start.nth)));
  const [live, setLive] = useState(start.live);
  const frame = frames[Math.min(at, frames.length - 1)];
  const showsPage = !!frame?.page && (live || !frame.shot);
  // The pages opened so far, kept mounted.
  const [opened, setOpened] = useState<readonly string[]>([]);
  const pages = showsPage && !opened.includes(frame!.page!) ? [...opened, frame!.page!] : opened;
  if (pages !== opened) setOpened(pages);
  const step = useCallback((by: number) => setAt((n) => (n + by + frames.length) % frames.length), [frames.length]);
  const zoom = usePanZoom(at);
  const root = useRef<HTMLDivElement>(null);

  useWatchEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    root.current?.focus({ preventScroll: true });
    return () => before?.focus?.({ preventScroll: true });
  }, []);
  // Capture phase and first: the card below and the app both want Escape and the arrows.
  useWatchEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (e.metaKey || e.ctrlKey || e.altKey || (e.key !== "Escape" && !by)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (by) step(by); else onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [step, onClose]);

  const touch = useRef<{ x: number; y: number } | null>(null);
  const swipe = {
    onTouchStart: (e: TouchEvent) => { touch.current = e.touches.length === 1 && !zoom.zoomed ? { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY } : null; },
    onTouchEnd: (e: TouchEvent) => {
      const from = touch.current, to = e.changedTouches[0];
      touch.current = null;
      if (!from || !to || Math.abs(to.clientX - from.x) < 50 || Math.abs(to.clientX - from.x) < Math.abs(to.clientY - from.y)) return;
      step(to.clientX < from.x ? 1 : -1);
    },
  };

  if (!frame) return null;
  const several = designOptions(decision).length > 1;
  const depth = (f: DesignFrame) => frames.filter((g) => g.option === f.option).length;
  const label = (f: DesignFrame) => {
    const screen = f.shot?.label ?? String(f.nth + 1);
    if (f.option !== null && !several && !decision.today_shots?.length) return depth(f) > 1 ? screen : designOptionName(decision.options[f.option]);
    const whose = f.option === null ? t("Today") : several ? designOptionName(decision.options[f.option]) : t("New");
    return depth(f) > 1 ? `${whose} · ${screen}` : whose;
  };
  const option = frame.option ?? (several ? null : designOptions(decision)[0]!);
  const on = option !== null && !!chosen?.has(option);
  const held = option !== null ? pick?.held?.(option) : undefined;
  const choose = () => { if (option === null || !pick) return; if (!pick.toggles) onClose(); pick.onPick(option); };
  return createPortal(
    <div ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label(frame)} className="design-view" data-design-viewer {...isolate}>
      <div className="design-view-big" ref={zoom.surfaceRef} data-zoomed={zoom.zoomed ? "" : undefined} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} {...swipe}>
        {frame.shot && !showsPage && (
          <div className="design-view-picture" key={at} {...zoom.imageProps} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }} data-design-picture>
            <PictureImg src={frame.shot.src} alt={frame.shot.alt} draggable={false} />
          </div>
        )}
        {pages.map((slug) => {
          const shown = showsPage && frame.page === slug;
          const phone = decision.options.some((o) => o.page_slug === slug && o.shots?.length && (shown && frame.shot ? isTallShot(frame.shot) : o.shots.every(isTallShot)));
          return <LivePage key={slug} slug={slug} decisionId={decision._id} shown={shown} phone={phone} title={label(frame)} />;
        })}
      </div>
      {frames.length > 1 && (
        <>
          <button type="button" className="design-view-nav" data-side="prev" onClick={() => step(-1)} aria-label={t("Previous")}><ChevronLeft aria-hidden /></button>
          <button type="button" className="design-view-nav" data-side="next" onClick={() => step(1)} aria-label={t("Next")}><ChevronRight aria-hidden /></button>
        </>
      )}
      <button type="button" className="design-view-close" onClick={onClose} aria-label={t("Close")}><X aria-hidden /></button>
      <div className="design-view-bar">
        {frames.length > 1 && frames.map((f, i) => (
          <button type="button" key={i} aria-current={f === frame} onClick={() => setAt(i)} data-design-frame={i}>{label(f)}</button>
        ))}
        {frame.page && frame.shot && (
          <button type="button" className="design-view-live" onClick={() => setLive((v) => !v)} data-design-live={showsPage ? "on" : "off"}>{showsPage ? t("Picture") : t("Try it")}</button>
        )}
        {pick && option !== null && (
          <button type="button" className="design-view-pick" disabled={!!held} title={held} onClick={choose} data-design-pick={option}>
            {several ? (on ? t("{name} picked", { name: designOptionName(decision.options[option]) }) : t("Pick {name}", { name: designOptionName(decision.options[option]) })) : designOptionName(decision.options[option])}
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** A version's page, usable, past its gates for the people the card asks. */
function LivePage({ slug, decisionId, shown, phone, title }: { slug: string; decisionId?: string; shown: boolean; phone: boolean; title: string }) {
  const { theme } = useTheme();
  const { info, keys, error } = usePageInfo(slug, decisionId);
  const state = info?.locked ? "locked" as const : info?.missing ? "missing" as const : !info && error ? "failed" as const : null;
  // Its address is fixed when it is first framed: a comment or a republish under the reader never reloads what they are trying.
  const [src, setSrc] = useState<string>();
  if (!src && info && !state) setSrc(pageEmbedSrc(slug, theme, keys, info.version));
  // Its own class: the one frameAttributes gives hides a frame until the message embed around it marks it loaded.
  return (
    <div className="design-view-page" hidden={!shown} data-phone={phone ? "" : undefined} data-design-page={slug}>
      {state ? <PageNote slug={slug} state={state} /> : src && <iframe {...frameAttributes({ src })} className="block" src={src} title={title} />}
    </div>
  );
}
