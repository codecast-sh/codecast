import { useLayoutEffect, useRef, type RefObject } from "react";
import { useOpenReveal } from "../lib/revealHost";
import { useMountEffect } from "./useMountEffect";

// Ignore height changes below the reader while they open or resize a row.
export function useTranscriptRowHolds(
  containerRef: RefObject<HTMLElement | null>,
  setUserScrolled: (value: boolean) => void,
) {
  const scrollHoldRef = useRef<{ key: string | number; until: number } | null>(null);
  // An inline reveal band is the same case: it opens under the reference the
  // reader just clicked, so its row's growth (and its fold on close) is below
  // the visible point and must never move the conversation. The row holding
  // the open band is held while it is open, and for a moment after it closes
  // while the row settles back.
  const openReveal = useOpenReveal();
  const revealRowRef = useRef<{ key: string; until: number } | null>(null);
  // Like a receipt toggle, opening one latches userScrolled too, so a band
  // opened near the tail is never re-pinned to the bottom.
  useLayoutEffect(() => {
    const anchor = openReveal?.anchor;
    const key = anchor && containerRef.current?.contains(anchor) ? anchor.closest<HTMLElement>("[data-vkey]")?.dataset.vkey : undefined;
    if (key) {
      revealRowRef.current = { key, until: Infinity };
      setUserScrolled(true);
    } else if (revealRowRef.current) {
      revealRowRef.current = { ...revealRowRef.current, until: Date.now() + 800 };
    }
  }, [openReveal, setUserScrolled]);

  // A resize grip (HeightGrip) drags the bottom edge of a frame in a row: the
  // row is held while it is dragged, so its growth never shifts the rows on
  // screen, and the tail unpins, so the bottom follows the pointer instead of
  // the frame climbing away from it.
  useMountEffect(() => {
    const sc = containerRef.current;
    if (!sc) return;
    const onDown = (e: PointerEvent) => {
      const grip = (e.target as Element | null)?.closest?.(".height-grip");
      const key = grip?.closest<HTMLElement>("[data-vkey]")?.dataset.vkey;
      if (!key) return;
      scrollHoldRef.current = { key, until: Infinity };
      setUserScrolled(true);
      const release = () => {
        window.removeEventListener("pointerup", release, true);
        window.removeEventListener("pointercancel", release, true);
        if (scrollHoldRef.current?.key === key) scrollHoldRef.current = { key, until: Date.now() + 800 };
      };
      window.addEventListener("pointerup", release, true);
      window.addEventListener("pointercancel", release, true);
    };
    sc.addEventListener("pointerdown", onDown, true);
    return () => sc.removeEventListener("pointerdown", onDown, true);
  });

  return { scrollHoldRef, revealRowRef };
}
