// The /priorities keyboard focus (both apps may read it, so relative imports
// only): the stops j/k walk in page order over the list's flat items
// (lib/prioritySections), where the focus lands after a store push or a fold,
// and what Enter does on a stop. A stop is a priority row (a past fold's rows
// while it is open), one of the items its row draws (not in Compact), or a
// folded heading; after the sections, each Completed timeline entry and the
// items it draws (timelineStops).
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { priorityHref } from "./priorities";
import { leftoverModel, workModel, type PriorityModel } from "./priorityList";

/** The list's flat items as this module reads them (extra fields allowed). `under`: heading keys, outermost first. */
export type NavItem =
  | { kind: "heading"; key: string; level: "section" | "group" }
  | { kind: "row"; key: string; row: PriorityRow; under: readonly string[] }
  | { kind: "past"; key: string; under: readonly string[]; rows: readonly PriorityRow[] };

export type FocusStop = {
  /** `row:<short_id>`, `it:<short_id>/<item short_id>` or `head:<heading key>`. */
  key: string;
  kind: "row" | "item" | "heading";
  short_id?: string;
  /** An item stop's item (its short id: `ct-12`, `pl-3`, a session's). */
  item?: string;
  heading?: string;
  /** The headings it sits under, outermost first (a heading's: its ancestors). */
  under: readonly string[];
};

export const rowFocusKey = (shortId: string) => `row:${shortId}`;
export const itemFocusKey = (shortId: string, item: string) => `it:${shortId}/${item}`;
export const headingFocusKey = (heading: string) => `head:${heading}`;

/** The headings a heading sits under, outermost first: the prefixes of its key split on "/" (`ws:a/person:u` sits under `ws:a`). */
export function headingAncestors(heading: string): string[] {
  const parts = heading.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * The folds that apply to `items`: a folded key counts only while its
 * heading is drawn there. An undrawn one (another grouping's, a hidden
 * workspace's section) stays stored for when it draws again, and folds
 * nothing meanwhile. The same set when every folded key is drawn.
 */
export function drawnFolds(items: readonly NavItem[], folded: ReadonlySet<string>): ReadonlySet<string> {
  if (!folded.size) return folded;
  const out = new Set<string>();
  for (const i of items) if (i.kind === "heading" && folded.has(i.key)) out.add(i.key);
  return out.size === folded.size ? folded : out;
}

/**
 * The stops in page order. A row is a stop unless a heading it sits under is
 * folded, and the items it draws follow it unless Compact; a heading is a stop
 * while it is folded and sits under no folded heading. A past fold is never
 * a stop itself; while it is open (`openPast`, by its key) its rows are, as
 * rows are. Only folds of drawn headings apply (drawnFolds).
 */
export function focusStops(
  items: readonly NavItem[],
  opts: { folded: ReadonlySet<string>; compact: boolean; itemsOf: (row: PriorityRow) => readonly string[]; openPast?: ReadonlySet<string> },
): FocusStop[] {
  const folded = drawnFolds(items, opts.folded);
  const hidden = (under: readonly string[]) => under.some((h) => folded.has(h));
  const stops: FocusStop[] = [];
  const addRow = (row: PriorityRow, under: readonly string[]) => {
    const short_id = row.short_id;
    stops.push({ key: rowFocusKey(short_id), kind: "row", short_id, under });
    if (opts.compact) return;
    for (const item of opts.itemsOf(row)) stops.push({ key: itemFocusKey(short_id, item), kind: "item", short_id, item, under });
  };
  for (const item of items) {
    if (item.kind === "heading") {
      const under = headingAncestors(item.key);
      if (folded.has(item.key) && !hidden(under)) stops.push({ key: headingFocusKey(item.key), kind: "heading", heading: item.key, under });
    } else if (!hidden(item.under)) {
      if (item.kind === "row") addRow(item.row, item.under);
      else if (opts.openPast?.has(item.key)) for (const row of item.rows) addRow(row, item.under);
    }
  }
  return stops;
}

/** A list row's item stops: the open work it draws (workModel), its own session among them only while it needs you. */
export function rowItems(model: PriorityModel): string[] {
  return workModel(model).open.map((i) => i.short_id);
}

/** What a Completed timeline entry left open (leftoverModel), in the order it draws them: open items off the critical path, then low-priority tasks. */
export function timelineItems(model: PriorityModel): string[] {
  const m = leftoverModel(model);
  return [...m.open, ...m.low].map((i) => i.short_id);
}

/** The Completed timeline's stops, which follow the sections': each entry (newest first), then the items it draws while expanded (`open`, by short id) and not Compact. */
export function timelineStops(rows: readonly PriorityRow[], opts: { compact: boolean; open: ReadonlySet<string>; itemsOf: (row: PriorityRow) => readonly string[] }): FocusStop[] {
  return rows.flatMap((row) => [
    { key: rowFocusKey(row.short_id), kind: "row" as const, short_id: row.short_id, under: [] },
    ...(opts.compact || !opts.open.has(row.short_id) ? [] : opts.itemsOf(row).map((item) => ({ key: itemFocusKey(row.short_id, item), kind: "item" as const, short_id: row.short_id, item, under: [] }))),
  ]);
}

/** The next stop's key in `dir`: from no focus, the first (1) or last (-1); it stops at either end, never wraps. */
export function moveFocus(stops: readonly FocusStop[], current: string | null, dir: 1 | -1): string | null {
  if (!stops.length) return null;
  const i = current == null ? -1 : stops.findIndex((s) => s.key === current);
  if (i === -1) return (dir === 1 ? stops[0] : stops[stops.length - 1]).key;
  return stops[Math.max(0, Math.min(stops.length - 1, i + dir))].key;
}

/**
 * Where the focus goes when the stops change (a store push, a fold): the same
 * stop while it is there; else the outermost heading it sat under that is now
 * a stop (its group folded); else, for a heading that unfolded, the first
 * stop under it (what it revealed); else an item's row; else the nearest
 * stop by its old place, the next one first. Null with no stops.
 */
export function resolveFocus(current: string | null, prevStops: readonly FocusStop[], nextStops: readonly FocusStop[]): string | null {
  if (current == null || !nextStops.length) return null;
  const next = new Set(nextStops.map((s) => s.key));
  if (next.has(current)) return current;
  const i = prevStops.findIndex((s) => s.key === current);
  if (i === -1) return nextStops[0].key;
  const old = prevStops[i];
  const folded = old.under.find((h) => next.has(headingFocusKey(h)));
  if (folded) return headingFocusKey(folded);
  const revealed = old.heading ? nextStops.find((s) => s.under.includes(old.heading!)) : undefined;
  if (revealed) return revealed.key;
  if (old.kind === "item" && old.short_id && next.has(rowFocusKey(old.short_id))) return rowFocusKey(old.short_id);
  for (let j = i + 1; j < prevStops.length; j++) if (next.has(prevStops[j].key)) return prevStops[j].key;
  for (let j = i - 1; j >= 0; j--) if (next.has(prevStops[j].key)) return prevStops[j].key;
  return nextStops[0].key;
}

/** What a key does on a stop, as data for the page to carry out. */
export type FocusAction = { open: string } | { unfold: string };

/**
 * What Enter does on the focused stop: a priority opens what its title does
 * (its own session on a row a session runs, else its page), an item opens its
 * session, task or plan, a folded heading unfolds. `model` is the stop's
 * priority's (none for a heading).
 */
export function focusAction(stop: FocusStop, model: Pick<PriorityModel, "open" | "low" | "done" | "session"> | undefined): FocusAction | null {
  if (stop.kind === "heading") return stop.heading ? { unfold: stop.heading } : null;
  if (stop.kind === "row") return stop.short_id ? { open: model?.session?.href ?? priorityHref(stop.short_id) } : null;
  const item = model && [...model.open, ...model.low, ...model.done].find((x) => x.short_id === stop.item);
  return item ? { open: item.href } : null;
}
