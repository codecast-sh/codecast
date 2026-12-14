// The /priorities keyboard focus (web): which stop j/k have landed on
// (lib/priorityNav focusStops over the list's flat items, then the Completed
// timeline's entries, timelineStops), and what the
// page's keys do there (usePriorityKeys). The focus is virtual: the page marks
// the focused element with `data-kb-focus` and DOM focus never moves onto a
// control, so a control that holds DOM focus keeps its own Enter. A walk
// takes DOM focus off a control in the page (a button clicked a moment ago),
// so Enter then acts on the stop the walk reached, not on that control.
import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { PriorityRow } from "../../lib/priorities";
import { type PriorityModel } from "../../lib/priorityList";
import { focusAction, focusStops, moveFocus, resolveFocus, timelineItems, timelineStops, type FocusAction, type FocusStop } from "../../lib/priorityNav";
import type { SectionItem } from "../../lib/prioritySections";
import { usePriorityKeys } from "./usePriorityKeys";

export type PriorityFocusOptions = {
  /** Every item the list builds, before folds filter them. */
  items: readonly SectionItem[];
  folded: ReadonlySet<string>;
  compact: boolean;
  /** The rows' models by short id: which items each row draws, and what Enter does on one. */
  models: ReadonlyMap<string, PriorityModel>;
  /** The past folds open, by their item key: their rows are stops. */
  openPast: ReadonlySet<string>;
  /** The Completed timeline's entries in page order: stops after the sections'. */
  timeline: readonly PriorityRow[];
  /** The timeline entries expanded, by short id: their items are stops. */
  openCompleted: ReadonlySet<string>;
  /** The page is the active pane (useTabActive): the keys answer only then. */
  active: boolean;
  /** The page's root element: the focused element and the search box are looked up inside it. */
  root: RefObject<HTMLElement | null>;
  onUnfold: (heading: string) => void;
  navigate: (href: string) => void;
};

/** The element the page marks as focused (`data-kb-focus`), for a key that may hold any character. */
const focusedElement = (root: HTMLElement, key: string) => root.querySelector(`[data-kb-focus="${key.replace(/["\\]/g, "\\$&")}"]`);

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Takes DOM focus off a control inside the page (never off a field, where the person is typing). */
function releaseControl(root: HTMLElement | null) {
  const el = document.activeElement;
  if (root && el instanceof HTMLElement && el !== root && root.contains(el) && !el.closest(EDITABLE)) el.blur();
}

/** The stops' content, so a new list holding the same stops in the same places is no change. */
const stopsSig = (stops: readonly FocusStop[]) => stops.map((s) => `${s.key} ${s.under.join(" ")}`).join("\n");

export function usePriorityFocus(opts: PriorityFocusOptions): { focused: string | null } {
  const { items, folded, compact, models, openPast, timeline, openCompleted } = opts;
  const stops = useMemo(
    () => [
      ...focusStops(items, { folded, compact, itemsOf: (row) => { const m = models.get(row.short_id); return m ? m.open.map((x) => x.short_id) : []; }, openPast }),
      ...timelineStops(timeline, { compact, open: openCompleted, itemsOf: (row) => { const m = models.get(row.short_id); return m ? timelineItems(m) : []; } }),
    ],
    [items, folded, compact, models, openPast, timeline, openCompleted],
  );

  // The focus and the stops it was resolved against, by content (`sig`). When
  // the stops change (a push, a fold) the focus follows them during this
  // render (resolveFocus): React re-runs the render before committing, so
  // nothing paints twice. A list rebuilt with the same stops (a new items
  // array, an inline Set) changes nothing and costs no second pass.
  const sig = useMemo(() => stopsSig(stops), [stops]);
  const [held, setHeld] = useState<{ key: string | null; sig: string; stops: readonly FocusStop[] }>(() => ({ key: null, sig, stops }));
  let focused = held.key;
  // With no focus there is nothing to follow: the list changing (a filter, a search) costs no second pass.
  if (held.key != null && held.sig !== sig) {
    focused = resolveFocus(held.key, held.stops, stops);
    setHeld({ key: focused, sig, stops });
  }
  const focusOn = (key: string | null) => setHeld({ key, sig, stops });

  const act = (a: FocusAction) => {
    if ("unfold" in a) opts.onUnfold(a.unfold);
    else opts.navigate(a.open);
  };
  const open = () => {
    const stop = focused == null ? undefined : stops.find((s) => s.key === focused);
    const action = stop ? focusAction(stop, stop.short_id ? models.get(stop.short_id) : undefined) : null;
    if (!action) return false;
    act(action);
    return true;
  };
  const walk = (dir: 1 | -1) => () => {
    const next = moveFocus(stops, focused, dir);
    if (next == null) return false;
    releaseControl(opts.root.current);
    focusOn(next);
    return true;
  };

  usePriorityKeys(opts.active, {
    next: walk(1),
    prev: walk(-1),
    open,
    search: () => {
      const box = opts.root.current?.querySelector<HTMLElement>("[data-priorities-search]") ?? opts.root.current?.querySelector<HTMLElement>("[data-priorities-search-open]");
      if (!box) return false;
      if (box.hasAttribute("data-priorities-search-open")) { box.click(); return true; }
      box.focus();
      return true;
    },
    escape: () => {
      if (focused == null) return false;
      focusOn(null);
      return true;
    },
  });

  useLayoutEffect(() => {
    const root = opts.root.current;
    if (focused && root) focusedElement(root, focused)?.scrollIntoView({ block: "nearest" });
  }, [focused, opts.root]);

  return { focused };
}
