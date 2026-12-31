// The phone's Tracker filter, as pure decisions: which trackers the sheet
// offers, what a tap does to the pick, and what the chip says. Every rule is
// web's own (@codecast/web/lib/taskTracker, trackerLook); this file only turns
// them into the rows of a sheet. No React Native here, so
// lib/taskTrackerView.test.ts reads what the phone draws.
import {
  CODECAST_TRACKER, compareTrackers, keepsTrackerScope, parseTrackerFilter, trackerCounts, trackerOf, trackerScopeCounts, trackerScopeNoun, trackerScopes, unlistedPlaceLabel, usedTrackers,
  type TrackerSource, type TrackerTask,
} from '@codecast/web/lib/taskTracker';
import { TRACKER_ORDER, trackerName } from '@codecast/web/lib/trackerLook';

/** One row of a pick sheet: a tracker, or one place inside it. */
export type TrackerChoice = { key: string; label: string; count: number; selected: boolean };

/** The trackers the sheet offers: the ones this workspace uses plus any already
 *  picked (a pick from before a workspace switch stays listed so it can be
 *  cleared), in the shared provider order. None when the workspace uses no
 *  tracker beside codecast and nothing is picked. */
export function trackerChoices(input: { rows: TrackerTask[]; sources: Pick<TrackerSource, 'provider'>[]; counted: TrackerTask[]; filter: string }): TrackerChoice[] {
  const picked = parseTrackerFilter(input.filter);
  const used = usedTrackers(input.rows, input.sources, TRACKER_ORDER);
  const counts = trackerCounts(input.counted);
  return [...new Set([...used, ...picked])]
    .sort((a, b) => compareTrackers(TRACKER_ORDER, a, b))
    .map((id) => ({ key: id, label: trackerName(id), count: counts[id] ?? 0, selected: picked.includes(id) }));
}

/** What the open Tracker sheet draws, as one string: each row's words, count
 *  and check, and whether Any is checked. Equal strings draw the same sheet. */
export const sheetSignature = (choices: TrackerChoice[], filter: string): string =>
  `${filter ? 0 : 1}|${choices.map((c) => `${c.key}:${c.label}:${c.count}:${c.selected ? 1 : 0}`).join('|')}`;

/** The pick after a tap: the tracker joins the pick or leaves it, in the shared order. */
export function toggleTracker(filter: string, id: string): string {
  const picked = parseTrackerFilter(filter);
  const next = picked.includes(id) ? picked.filter((p) => p !== id) : [...picked, id];
  return next.sort((a, b) => compareTrackers(TRACKER_ORDER, a, b)).join(',');
}

/** The scope after the pick changed: it narrows one tracker, so it stays only
 *  while that one is still the only pick (web's rule). */
export const scopeAfterPick = (before: string, after: string, scope: string): string => (keepsTrackerScope(before, after) ? scope : '');

/** The places one picked tracker can narrow to (a repository, a team, a
 *  project), or null when the pick is not exactly one tracker or it has no
 *  place to name. A scope the rows no longer record still lists, so it can be cleared. */
export function scopeChoices(input: {
  rows: TrackerTask[]; sources: TrackerSource[]; counted: TrackerTask[]; filter: string; scope: string;
}): { noun: string; choices: TrackerChoice[] } | null {
  const picked = parseTrackerFilter(input.filter);
  if (picked.length !== 1) return null;
  const tracker = picked[0];
  const places = trackerScopes(input.rows, input.sources, tracker);
  if (places.length === 0 && !input.scope) return null;
  const counts = trackerScopeCounts(input.counted, tracker);
  const known = new Set(places.map((p) => p.key));
  const all = [...(input.scope && !known.has(input.scope) ? [{ key: input.scope, label: unlistedPlaceLabel(input.rows, tracker, input.scope) }] : []), ...places];
  return {
    noun: trackerScopeNoun(input.sources, tracker),
    choices: all.map((p) => ({ key: p.key, label: p.label, count: counts[p.key] ?? 0, selected: p.key === input.scope })),
  };
}

/** What the filter's chip says: the picked trackers by name, and the place
 *  after the tracker when one is chosen. Empty when no tracker is picked. */
export function trackerChipLabel(input: { filter: string; scope: string; rows: TrackerTask[]; sources: TrackerSource[] }): string {
  const picked = parseTrackerFilter(input.filter);
  if (picked.length === 0) return '';
  const names = picked.map(trackerName).join(', ');
  if (picked.length !== 1 || !input.scope) return names;
  const place = trackerScopes(input.rows, input.sources, picked[0]).find((p) => p.key === input.scope)?.label
    ?? unlistedPlaceLabel(input.rows, picked[0], input.scope);
  return `${names}: ${place}`;
}

/** The rows a person can see: those whose status the list is not holding back. */
export const rowsOnScreen = <T extends { status: string }>(rows: T[], hidden: readonly string[]): T[] =>
  (hidden.length ? rows.filter((r) => !hidden.includes(r.status)) : rows);

/** A row's tracker as the Group by option files it. */
export const trackerGroupKey = (t: TrackerTask): string => trackerOf(t);

/** Group keys in the shared provider order, codecast's own first. */
export const trackerGroupOrder = (keys: string[]): string[] => [...keys].sort((a, b) => compareTrackers(TRACKER_ORDER, a, b));

export { CODECAST_TRACKER, trackerName };
