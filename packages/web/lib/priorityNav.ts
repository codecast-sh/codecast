// The /priorities keyboard focus (both apps may read it, so relative imports
// only): the stops j/k walk in page order over the list's flat items
// (lib/prioritySections), where the focus lands after a store push or a fold,
// and what Enter, o and s do on a stop. A stop is a priority row, one of the
// milestones its row draws (not in Compact), or a folded heading.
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
 * The stops in page order. A row is a stop unless a heading it sits under is
 * folded, and its milestones follow it unless Compact; a heading is a stop
 * while it is folded and sits under no folded heading. Past folds are never
 * stops.
 */
export function focusStops(
  items: readonly NavItem[],
  opts: { folded: ReadonlySet<string>; compact: boolean; milestonesOf: (row: PriorityRow) => readonly string[] },
): FocusStop[] {
  const hidden = (under: readonly string[]) => under.some((h) => opts.folded.has(h));
  const stops: FocusStop[] = [];
  for (const item of items) {
    if (item.kind === "heading") {
      const under = headingAncestors(item.key);
      if (opts.folded.has(item.key) && !hidden(under)) stops.push({ key: headingFocusKey(item.key), kind: "heading", heading: item.key, under });
    } else if (item.kind === "row") {
      if (hidden(item.under)) continue;
      const short_id = item.row.short_id;
      stops.push({ key: rowFocusKey(short_id), kind: "row", short_id, under: item.under });
      if (opts.compact) continue;
      for (const step_key of opts.milestonesOf(item.row)) {
        stops.push({ key: milestoneFocusKey(short_id, step_key), kind: "milestone", short_id, step_key, under: item.under });
      }
    }
  }
  return stops;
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
 * a stop (its group folded); else a milestone's row; else the nearest stop by
 * its old place, the next one first. Null with no stops.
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
  if (old.kind === "milestone" && old.short_id && next.has(rowFocusKey(old.short_id))) return rowFocusKey(old.short_id);
  for (let j = i + 1; j < prevStops.length; j++) if (next.has(prevStops[j].key)) return prevStops[j].key;
  for (let j = i - 1; j >= 0; j--) if (next.has(prevStops[j].key)) return prevStops[j].key;
  return nextStops[0].key;
}

/**
 * The milestones a list row always draws, in its order: the open critical
 * ones and any that read Needs you, done or polish (the rule of
 * components/priorities/PriorityBlock Milestones and the phone's
 * milestoneSections(...).open).
 */
export function listedMilestones(model: Pick<PriorityModel, "milestones">): string[] {
  return model.milestones.filter((m) => m.state.kind === "needs_you" || (m.tier === "critical" && !m.done)).map((m) => m.key);
}

/** What a key does on a stop, as data for the page to carry out. */
export type FocusAction =
  | { open: string }
  | { resume: string }
  | { expand: string }
  | { unfold: string }
  | { start: string };

const LIVE_KINDS = new Set(["needs_you", "working", "dormant", "idle"]);

/** The href of the live session a milestone's state is about, or null. */
function resumeHref(m: MilestoneModel): string | null {
  return m.state.session && LIVE_KINDS.has(m.state.kind) ? m.state.session.href : null;
}

/**
 * What a key does on the focused stop. `open` (Enter): a priority opens its
 * page; a milestone resumes its live session, else opens in place; a folded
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
  if (key === "open") return resume ? { resume } : { expand: m.key };
  if (key === "resume") return resume ? { resume } : null;
  if (model.row.status !== "active" || m.done) return null;
  return { start: milestoneStartHref(model.row, m, task) };
}
