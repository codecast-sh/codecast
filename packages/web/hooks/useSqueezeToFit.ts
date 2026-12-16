import { useLayoutEffect, type RefObject } from "react";
import { afterLayout } from "../lib/afterLayout";

/**
 * Progressive shedding for a single-line toolbar row whose content varies.
 *
 * Fixed container-query breakpoints cannot know how many chips a row happens
 * to carry, so a row that fits at 900px with two chips overflows at 1100px
 * with nine. This hook measures instead: it raises a squeeze level on the row
 * until the row's content fits its box, and lowers it again when room comes
 * back. The row gets `data-squeeze="1 2 …"` (every level up to the current
 * one, space separated), so CSS sheds the lowest-value parts first with plain
 * attribute selectors: `[data-squeeze~="1"] .cq-sq1 { display: none }`.
 *
 * The row must be able to overflow for the measurement to see it: give the
 * item that should win (a title) a real `min-width`, and mark everything else
 * `flex-shrink: 0`. A child that silently shrinks to nothing never registers
 * as overflow, so it never triggers a shed.
 *
 * Every level is tried from zero on each pass, so the answer is the smallest
 * level that fits and never drifts. The trials happen inside one task, so no
 * intermediate state paints. Content changes are watched through a
 * MutationObserver; width changes through a ResizeObserver (height-only
 * resizes are ignored: only the row's width can change what fits).
 * Content no observer can see (an input's value is a property, not a DOM
 * mutation) is passed as `contentKey`: a new key fits the row again.
 */
/**
 * One measured pass: the smallest level whose content fits, applied to the row.
 * Exported so a harness (and a test) can drive the real logic, not a copy.
 */
export function applySqueeze(row: HTMLElement, maxLevel: number, slack = 1): number {
  // Every level from zero, never a walk from the last answer: shedding is not
  // monotonic. Level 5 gives the title a floor, which widens a short title, so
  // level 5 can overflow where level 4 fits; a walk down from 6 stopped at 5
  // and held the header at 6 (status, facts and Ship hidden) after a rename.
  // A trial costs about 0.4 ms on a real conversation page, so a pass costs
  // one trial per level up to the answer: 0.4 ms when the row fits whole,
  // about 3 ms at the deepest level (against 0.7 ms for the walk's two).
  for (let level = 0; level <= maxLevel; level++) {
    const tokens = Array.from({ length: level }, (_, i) => String(i + 1)).join(" ");
    if (tokens) row.setAttribute("data-squeeze", tokens);
    else row.removeAttribute("data-squeeze");
    if (row.scrollWidth <= row.clientWidth + slack) return level;
  }
  return maxLevel;
}

export function useSqueezeToFit(
  rowRef: RefObject<HTMLElement | null>,
  maxLevel: number,
  contentKey?: unknown,
  /** Pixels of overflow a level may leave (rounding); 0 for a row that must never spill. */
  slack = 1,
): void {
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    let raf = 0;
    let lastWidth = -1;

    const fit = () => {
      raf = 0;
      applySqueeze(row, maxLevel, slack);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(fit);
    };

    // A fit for a change made in script (the first one, the row's content, a
    // theme, a font) waits for the page to be laid out and runs before it
    // paints (lib/afterLayout). Fitted in the commit or in the next animation
    // frame, its first trial laid out the whole page the commit had just
    // changed: a conversation switch rebuilds the transcript under this
    // header and retitles it (ct-112330).
    let live = true;
    let queued = false;
    const fitLaidOut = () => {
      if (queued) return;
      queued = true;
      afterLayout(() => {
        queued = false;
        if (!live) return;
        fit();
        if (lastWidth < 0) lastWidth = row.clientWidth;
      });
    };

    fitLaidOut();
    // A resize is delivered after layout already; its fit waits a frame, so
    // the level it sets cannot resize the row inside its own callback.
    const ro = new ResizeObserver(() => {
      // The first fit, still to come, reads the width itself.
      if (lastWidth < 0) return;
      const w = row.clientWidth;
      if (w === lastWidth) return;
      lastWidth = w;
      schedule();
    });
    ro.observe(row);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(fitLaidOut);
    mo?.observe(row, { childList: true, subtree: true, characterData: true });
    // A style or theme switch (a class on <html>: Modern's larger title and
    // pills) restyles the row without touching it or its width, so the root's
    // class is watched too; it changes rarely.
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    // Web fonts land after first layout and change every measured width.
    document.fonts?.ready.then(fitLaidOut).catch(() => {});
    return () => {
      live = false;
      ro.disconnect();
      mo?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [rowRef, maxLevel, contentKey, slack]);
}
