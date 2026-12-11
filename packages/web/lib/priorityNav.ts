// The /priorities keyboard focus (both apps may read it, so relative imports
// only): the stops j/k walk in page order over the list's flat items
// (lib/prioritySections), where the focus lands after a store push or a fold,
// and what Enter, o and s do on a stop. A stop is a priority row (a past
// fold's rows while it is open), one of the milestones its row draws (not in
// Compact), or a folded heading; after the sections, each Completed timeline
// entry and the milestones it draws (timelineStops).
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { milestoneStartHref, priorityHref, type StartTask } from "./priorities";
import type { MilestoneModel, PriorityModel } from "./priorityList";

/** The list's flat items as this module reads them (extra fields allowed). `under`: heading keys, outermost first. */
export type NavItem =
  | { kind: "heading"; key: string; level: "section" | "group" }
  | { kind: "row"; key: string; row: PriorityRow; under: readonly string[] }
  | { kind: "past"; key: string; under: readonly string[]; rows: readonly PriorityRow[] };

export type FocusStop = {
  /** `row:<short_id>`, `ms:<short_id>/<step_key>` or `head:<heading key>`. */
  key: string;
  kind: "row" | "milestone" | "heading";
  short_id?: string;
  step_key?: string;
  heading?: string;
  /** The headings it sits under, outermost first (a heading's: its ancestors). */
  under: readonly string[];
};

export const rowFocusKey = (shortId: string) => `row:${shortId}`;
export const milestoneFocusKey = (shortId: string, stepKey: string) => `ms:${shortId}/${stepKey}`;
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
 * folded, and its milestones follow it unless Compact; a heading is a stop
 * while it is folded and sits under no folded heading. A past fold is never
 * a stop itself; while it is open (`openPast`, by its key) its rows are, as
 * rows are. Only folds of drawn headings apply (drawnFolds).
 */
export function focusStops(
  items: readonly NavItem[],
  opts: { folded: ReadonlySet<string>; compact: boolean; milestonesOf: (row: PriorityRow) => readonly string[]; openPast?: ReadonlySet<string> },
): FocusStop[] {
  const folded = drawnFolds(items, opts.folded);
  const hidden = (under: readonly string[]) => under.some((h) => folded.has(h));
  const stops: FocusStop[] = [];
  const addRow = (row: PriorityRow, under: readonly string[]) => {
    const short_id = row.short_id;
    stops.push({ key: rowFocusKey(short_id), kind: "row", short_id, under });
    if (opts.compact) return;
    for (const step_key of opts.milestonesOf(row)) {
      stops.push({ key: milestoneFocusKey(short_id, step_key), kind: "milestone", short_id, step_key, under });
    }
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

/** Which milestone lists a timeline entry has open: its critical ones (folded by default) and its polish (open by default). */
export type TimelineFolds = { criticalOpen: ReadonlySet<string>; polishClosed: ReadonlySet<string> };

/**
 * The milestones a Completed timeline entry draws, in its order: its
 * critical ones while that list is open, then its polish unless folded.
 */
export function timelineMilestones(model: Pick<PriorityModel, "row" | "milestones">, folds: TimelineFolds): string[] {
  const id = model.row.short_id;
  return [
    ...(folds.criticalOpen.has(id) ? model.milestones.filter((m) => m.tier === "critical").map((m) => m.key) : []),
    ...(folds.polishClosed.has(id) ? [] : polishInOrder(model.milestones).map((m) => m.key)),
  ];
}

/** A timeline entry's polish milestones as it draws them: the open ones, then the done ones. */
export function polishInOrder<T extends Pick<MilestoneModel, "tier" | "done">>(milestones: readonly T[]): T[] {
  const polish = milestones.filter((m) => m.tier === "polish");
  return [...polish.filter((m) => !m.done), ...polish.filter((m) => m.done)];
}

/** The Completed timeline's stops, which follow the sections': each entry (newest first), then the milestones it draws unless Compact. */
export function timelineStops(rows: readonly PriorityRow[], opts: { compact: boolean; milestonesOf: (row: PriorityRow) => readonly string[] }): FocusStop[] {
  return rows.flatMap((row) => [
    { key: rowFocusKey(row.short_id), kind: "row" as const, short_id: row.short_id, under: [] },
    ...(opts.compact ? [] : opts.milestonesOf(row).map((step_key) => ({ key: milestoneFocusKey(row.short_id, step_key), kind: "milestone" as const, short_id: row.short_id, step_key, under: [] }))),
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
 * stop under it (what it revealed); else a milestone's row; else the nearest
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
  if (old.kind === "milestone" && old.short_id && next.has(rowFocusKey(old.short_id))) return rowFocusKey(old.short_id);
  for (let j = i + 1; j < prevStops.length; j++) if (next.has(prevStops[j].key)) return prevStops[j].key;
  for (let j = i - 1; j >= 0; j--) if (next.has(prevStops[j].key)) return prevStops[j].key;
  return nextStops[0].key;
}

/** Which of a list row's finished milestones show (the Filter menu's Show rows): both off unless turned on. */
export type MilestoneShow = { done: boolean; polish: boolean };
export const SHOW_NONE: MilestoneShow = { done: false, polish: false };

/**
 * The milestones a list row draws: the open critical ones and any that read
 * Needs you, done or polish, always, in the row's order; then the polish ones
 * (open, then done) while Polish shows; then the done critical ones while
 * Done shows. `focus`, a milestone a link names, shows whatever is on. The rule of components/priorities/PriorityBlock Milestones
 * and the phone's list (packages/mobile components/priorities/PriorityParts Milestones).
 */
export function listedMilestones<T extends Pick<MilestoneModel, "key" | "tier" | "done" | "state">>(model: { milestones: readonly T[] }, show: MilestoneShow = SHOW_NONE, focus?: string | null): T[] {
  const place = (m: T): number | null => {
    if (m.state.kind === "needs_you" || (m.tier === "critical" && !m.done)) return 0;
    if (m.tier === "polish") return show.polish || m.key === focus ? (m.done ? 2 : 1) : null;
    return show.done || m.key === focus ? 3 : null;
  };
  return model.milestones.flatMap((m) => { const p = place(m); return p == null ? [] : [{ m, p }]; }).sort((a, b) => a.p - b.p).map(({ m }) => m);
}

/** How many milestones each Show row of the Filter menu (web) and sheet (phone) would add to the list. */
export type ShowCounts = { done: number; polish: number };

/** What turning on Done or Polish alone would add across `models` (the listed priorities, set-aside folds included): listedMilestones with it on, against both off. */
export function showCounts<T extends Pick<MilestoneModel, "key" | "tier" | "done" | "state">>(models: readonly { milestones: readonly T[] }[]): ShowCounts {
  const added = (show: MilestoneShow) => models.reduce((n, m) => n + listedMilestones(m, show).length - listedMilestones(m).length, 0);
  return { done: added({ done: true, polish: false }), polish: added({ done: false, polish: true }) };
}

/** What a key does on a stop, as data for the page to carry out. */
export type FocusAction =
  | { open: string }
  | { resume: string }
  | { expand: string }
  | { unfold: string }
  | { start: string };

const LIVE_KINDS = new Set(["needs_you", "error", "working", "shipping", "finished", "dormant", "idle"]);

/** The href of the live session a milestone's state is about, or null. */
function resumeHref(m: MilestoneModel): string | null {
  return m.state.session && LIVE_KINDS.has(m.state.kind) ? m.state.session.href : null;
}

/**
 * What a key does on the focused stop. `open` (Enter): a priority opens its
 * page; a milestone resumes its live session, else opens in place (`expand`:
 * its focus key); a folded
 * heading unfolds. `resume` (o): a milestone's live session, else nothing.
 * `start` (s): the Start composer on an open milestone of an active
 * priority, else nothing. `model` is the stop's priority's (none for a
 * heading); `task` reads a task for the Start brief.
 */
export function focusAction(
  key: "open" | "resume" | "start",
  stop: FocusStop,
  model: PriorityModel | undefined,
  task: (shortId: string) => StartTask | undefined,
): FocusAction | null {
  if (stop.kind === "heading") return key === "open" && stop.heading ? { unfold: stop.heading } : null;
  if (stop.kind === "row") return key === "open" && stop.short_id ? { open: priorityHref(stop.short_id) } : null;
  const m = model?.milestones.find((x) => x.key === stop.step_key);
  if (!model || !m) return null;
  const resume = resumeHref(m);
  if (key === "open") return resume ? { resume } : { expand: stop.key };
  if (key === "resume") return resume ? { resume } : null;
  if (model.row.status !== "active" || m.done) return null;
  return { start: milestoneStartHref(model.row, m, task) };
}
