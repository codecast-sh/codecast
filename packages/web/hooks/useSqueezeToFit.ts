import { useLayoutEffect, type RefObject } from "react";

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
export function applySqueeze(row: HTMLElement, maxLevel: number): number {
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
    if (row.scrollWidth <= row.clientWidth + 1) return level;
  }
  return maxLevel;
}

export const SQUEEZE_SKIP_ATTR = "data-squeeze-skip";

const inSkipped = (node: Node | null): boolean => {
  const el = node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
  return !!el?.closest(`[${SQUEEZE_SKIP_ATTR}]`);
};

export function mutationsAffectRow(records: readonly MutationRecord[]): boolean {
  return records.some((r) => {
    if (inSkipped(r.target)) return false;
    if (r.type !== "childList") return true;
    const nodes = [...Array.from(r.addedNodes), ...Array.from(r.removedNodes)];
    return !nodes.length || !nodes.every((n) => n.nodeType === 1 && (n as Element).hasAttribute(SQUEEZE_SKIP_ATTR));
  });
}

export function useSqueezeToFit(
  rowRef: RefObject<HTMLElement | null>,
  maxLevel: number,
  contentKey?: unknown,
): void {
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    let raf = 0;
    let lastWidth = -1;

    const fit = () => {
      raf = 0;
      applySqueeze(row, maxLevel);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(fit);
    };

    fit();
    lastWidth = row.clientWidth;
    const ro = new ResizeObserver(() => {
      const w = row.clientWidth;
      if (w === lastWidth) return;
      lastWidth = w;
      schedule();
    });
    ro.observe(row);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => { if (mutationsAffectRow(records)) schedule(); });
    mo?.observe(row, { childList: true, subtree: true, characterData: true });
    // A style or theme switch (a class on <html>: Modern's larger title and
    // pills) restyles the row without touching it or its width, so the root's
    // class is watched too; it changes rarely.
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    // Web fonts land after first layout and change every measured width.
    document.fonts?.ready.then(schedule).catch(() => {});
    return () => {
      ro.disconnect();
      mo?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [rowRef, maxLevel, contentKey]);
}
