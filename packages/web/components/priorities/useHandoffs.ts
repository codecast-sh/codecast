// A started task handing its line to its session. The server lists a task's
// live session in the task's place (convex priorityRead itemsFor), so one
// answer drops the task's line and adds the session's. When a list sees that
// happen to a task it was drawing, the session's line first takes the task's
// own slot, its mark and title turning from the task's into its own (ItemRow
// `from`, priorities-handoff.css), then glides to where its state sorts while
// the lines between make room (a FLIP), and its tint fades. For someone who
// asked for reduced motion the line goes straight to its place, tinted a moment.
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ItemLine } from "../../lib/priorityList";
import { prefersReducedMotion } from "../../lib/reducedMotion";
import { useWatchEffect } from "../../hooks/useWatchEffect";

/** How long the session's line holds the task's slot while its mark and title turn. */
export const HOLD_MS = 700;
/** The glide to its sorted place. */
export const RISE_MS = 520;
/** The whole handoff, its tint's fade included (priorities-handoff.css `item-handoff`). */
export const HANDOFF_MS = 2400;

type Lists = { open: readonly ItemLine[]; low: readonly ItemLine[] };

/** A task's line handed to a new session's: `slot` is the task's place among the open lines, -1 when it sat in the low-priority fold. */
export type Handoff = { session: string; from: ItemLine; slot: number };

const lineKey = (i: ItemLine) => `${i.kind}:${i.id}`;

/** The sessions `next` lists open that `prev` did not, each standing for a task `prev` listed and `next` no longer does. */
export function findHandoffs(prev: Lists, next: Lists): Handoff[] {
  const had = new Set([...prev.open, ...prev.low].map(lineKey));
  const out: Handoff[] = [];
  for (const s of next.open) {
    if (s.kind !== "session" || !s.task || had.has(lineKey(s))) continue;
    const isTask = (i: ItemLine) => i.kind === "task" && i.short_id === s.task;
    if (next.open.some(isTask) || next.low.some(isTask)) continue;
    const slot = prev.open.findIndex(isTask);
    const from = slot >= 0 ? prev.open[slot] : prev.low.find(isTask);
    if (from) out.push({ session: s.id, from, slot });
  }
  return out;
}

type Live = Handoff & { at: number; held: boolean };
const NONE: readonly Live[] = [];

/** `open` with each held session moved into the slot its task had. */
function holdSlots(open: readonly ItemLine[], live: readonly Live[]): readonly ItemLine[] {
  const held = live.filter((h) => h.held);
  if (!held.length) return open;
  const lines = [...open];
  for (const h of held) {
    const at = lines.findIndex((i) => i.kind === "session" && i.id === h.session);
    if (at < 0) continue;
    const [line] = lines.splice(at, 1);
    lines.splice(Math.min(h.slot, lines.length), 0, line);
  }
  return lines;
}

/** The rows of a list, by their line's key, where they stand now. */
function rowTops(list: HTMLElement | null): Map<string, number> {
  const tops = new Map<string, number>();
  list?.querySelectorAll<HTMLElement>(":scope > [data-item]").forEach((el) => tops.set(`${el.dataset.kind}:${el.dataset.item}`, el.getBoundingClientRect().top));
  return tops;
}

/**
 * The open lines to draw, with each handed-off session in its task's slot
 * while it holds, and `from`: the task each session line is taking over, for
 * as long as its handoff runs. `list` is the open lines' `<ul>`, whose rows
 * glide when a session leaves its task's slot.
 */
export function useHandoffs(open: readonly ItemLine[], low: readonly ItemLine[], list: RefObject<HTMLUListElement | null>) {
  const [seen, setSeen] = useState<Lists>({ open, low });
  const [live, setLive] = useState(NONE);
  if (seen.open !== open || seen.low !== low) {
    // Read while rendering the new lists (React's stored-previous-value pattern), so the first paint already holds the slot.
    setSeen({ open, low });
    const found = typeof document === "undefined" || document.hidden ? [] : findHandoffs(seen, { open, low });
    if (found.length) {
      const still = !prefersReducedMotion();
      const at = performance.now();
      setLive((was) => [...was.filter((h) => !found.some((f) => f.session === h.session)), ...found.map((f) => ({ ...f, at, held: still && f.slot >= 0 }))]);
    }
  }

  // Rows' places before a release, read by the layout effect after it.
  const before = useRef<Map<string, number> | null>(null);
  // Each run's two moments: its release from the task's slot, then its end.
  useWatchEffect(() => {
    if (!live.length) return;
    const now = performance.now();
    const timers = live.map((h) => h.held
      ? setTimeout(() => {
        before.current = rowTops(list.current);
        setLive((was) => was.map((x) => (x === h ? { ...x, held: false } : x)));
      }, Math.max(0, h.at + HOLD_MS - now))
      : setTimeout(() => setLive((was) => was.filter((x) => x !== h)), Math.max(0, h.at + HANDOFF_MS - now)));
    return () => timers.forEach(clearTimeout);
  }, [live, list]);

  const lines = useMemo(() => holdSlots(open, live), [open, live]);

  // FLIP: each row that moved starts where it stood and glides to its new place.
  useLayoutEffect(() => {
    const was = before.current;
    if (!was) return;
    before.current = null;
    const rows = list.current?.querySelectorAll<HTMLElement>(":scope > [data-item]");
    if (!rows) return;
    const moves: Array<[HTMLElement, number]> = [];
    rows.forEach((el) => {
      const top = was.get(`${el.dataset.kind}:${el.dataset.item}`);
      if (top != null) moves.push([el, top - el.getBoundingClientRect().top]);
    });
    for (const [el, dy] of moves) {
      if (Math.abs(dy) < 1 || typeof el.animate !== "function") continue;
      el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: RISE_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    }
  }, [lines, list]);

  const from = useMemo(() => new Map(live.map((h) => [h.session, h.from])), [live]);
  return { lines, from };
}
