"use client";

import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useLayoutFlag } from "../../hooks/useOverflows";
import { useT } from "../../hooks/useI18n";
import { useWatchEffect } from "../../hooks/useWatchEffect";

/** The composer fades the transcript's last lines (ComposerFade); answers held there are whole, so the fade lifts while they are. */
function useLiftComposerFade(ref: RefObject<HTMLElement | null>) {
  const id = useId();
  useWatchEffect(() => {
    const dock = ref.current;
    const feed = dock?.closest("[data-sv-feed]");
    const fade = feed?.closest("[data-cc-conversation]")?.querySelector<HTMLElement>("[data-composer-fade]");
    if (!dock || !feed || !fade || typeof IntersectionObserver === "undefined") return;
    const release = () => { if (fade.dataset.lifted === id) delete fade.dataset.lifted; };
    // The bottom tenth of the feed is where the fade falls.
    const watch = new IntersectionObserver((seen) => {
      if (seen[seen.length - 1]?.isIntersecting) fade.dataset.lifted = id;
      else release();
    }, { root: feed, rootMargin: "-90% 0px 0px 0px" });
    watch.observe(dock);
    return () => { watch.disconnect(); release(); };
  }, [id]);
}

/** A settled card's answer, held where its choices were, with the way on beside it. */
export function DecisionDockAnswer({ children, end }: { children: ReactNode; end?: ReactNode }) {
  const dock = useRef<HTMLDivElement>(null);
  useLiftComposerFade(dock);
  return (
    <div ref={dock} className="decision-dock flex items-center gap-3" data-decision-dock data-settled="">
      <div className="min-w-0 flex-1" data-decision-answer>{children}</div>
      {end}
    </div>
  );
}

// A card's answers, held at the bottom of the transcript for as long as any of
// the card is on screen, so a long decision is read with its choices in sight
// (decisions.css). The options sit side by side with their descriptions cut to
// three lines; the arrow opens them whole, and shows only when something is cut.
export function DecisionDock({ children }: { children: ReactNode }) {
  const t = useT();
  const dock = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [whole, setWhole] = useState(false);
  const cut = useLayoutFlag(
    ref,
    (el) => [...el.querySelectorAll<HTMLElement>("[data-option-words]")].some((w) => w.scrollHeight > w.clientHeight + 1),
    [],
    !whole,
  );
  useLiftComposerFade(dock);
  return (
    <div ref={dock} className="decision-dock" data-decision-dock data-whole={whole ? "" : undefined}>
      <div ref={ref}>{children}</div>
      {(cut || whole) && (
        <button type="button" onClick={() => setWhole((w) => !w)} aria-expanded={whole} aria-label={whole ? t("Collapse") : t("Expand")} className="absolute bottom-3 right-4 text-sol-text-dim hover:text-sol-text" data-decision-dock-toggle>
          {whole ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
        </button>
      )}
    </div>
  );
}
