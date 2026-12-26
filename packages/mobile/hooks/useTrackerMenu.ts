import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTrackerSources } from '@codecast/web/hooks/useSyncIssueSyncSources';
import { parseTrackerFilter, rowTrackerMarks, type TrackerTask } from '@codecast/web/lib/taskTracker';
import { showActionSheet, showPickSheet } from '@/lib/popups';
import { scopeAfterPick, scopeChoices, sheetSignature, toggleTracker, trackerChipLabel, trackerChoices } from '@/lib/taskTrackerView';

export type TrackerPick = { filter: string; scope: string };

/**
 * The Tracker filter of the Tasks list, for the phone: which trackers this
 * workspace uses (its sources and its rows, web's `usedTrackers`), whether rows
 * name their tracker, the chip, and the two sheets that change the pick. `rows`
 * are the list's rows before any filter, `counted` the rows on
 * screen every other filter keeps (what a tracker would leave), `shown` the rows the list draws.
 */
export function useTrackerMenu({ rows, counted, shown, pick, setPick, grouped, markOf }: {
  rows: TrackerTask[];
  counted: TrackerTask[];
  shown: TrackerTask[];
  pick: TrackerPick;
  setPick: (next: TrackerPick) => void;
  /** The list is grouped by tracker: its headers name it. */
  grouped: boolean;
  /** Draws a tracker's mark beside its row in the sheet. */
  markOf?: (tracker: string) => ReactNode;
}) {
  const sources = useTrackerSources();
  const choices = useMemo(() => trackerChoices({ rows, sources, counted, filter: pick.filter }), [rows, sources, counted, pick.filter]);
  const picked = useMemo(() => parseTrackerFilter(pick.filter), [pick.filter]);
  const marks = useMemo(() => rowTrackerMarks(shown, { grouped, picked: picked.length }), [shown, grouped, picked.length]);
  const chip = useMemo(() => trackerChipLabel({ filter: pick.filter, scope: pick.scope, rows, sources }), [pick.filter, pick.scope, rows, sources]);
  const scopes = useMemo(() => scopeChoices({ rows, sources, counted, filter: pick.filter, scope: pick.scope }), [rows, sources, counted, pick.filter, pick.scope]);

  // Several trackers can be picked, so the sheet stays up until Done. It draws
  // from the rows of that moment, not the ones it opened on.
  const latest = useRef({ rows, sources, counted });
  // The open sheet: who asked to hear about changes (only while it is mounted),
  // the pick it shows, and the numbers and labels it last drew.
  const sheet = useRef({ listeners: new Set<() => void>(), filter: '', drawn: '' });
  useEffect(() => {
    latest.current = { rows, sources, counted };
    const open = sheet.current;
    if (open.listeners.size === 0) return;
    // A change to a task field the sheet does not draw leaves this the same.
    if (sheetSignature(trackerChoices({ rows, sources, counted, filter: open.filter }), open.filter) !== open.drawn) open.listeners.forEach((redraw) => redraw());
  }, [rows, sources, counted]);
  const openTrackers = useCallback(() => {
    let { filter, scope } = pick;
    const open = sheet.current;
    open.filter = filter;
    const choose = (next: string) => {
      scope = scopeAfterPick(filter, next, scope);
      filter = next;
      open.filter = next;
      setPick({ filter, scope });
    };
    showPickSheet('Tracker', () => {
      const choices = trackerChoices({ ...latest.current, filter });
      open.drawn = sheetSignature(choices, filter);
      return [
        { label: 'Any', selected: !filter, onPress: () => choose('') },
        ...choices.map((c) => ({
          label: `${c.label} (${c.count})`,
          mark: markOf?.(c.key),
          selected: c.selected,
          onPress: () => choose(toggleTracker(filter, c.key)),
        })),
      ];
    }, (redraw) => {
      open.listeners.add(redraw);
      return () => { open.listeners.delete(redraw); };
    });
  }, [pick, setPick, markOf]);

  const pickScope = useCallback(() => {
    if (!scopes) return;
    showActionSheet(scopes.noun, [
      { label: 'Any', selected: !pick.scope, onPress: () => setPick({ filter: pick.filter, scope: '' }) },
      ...scopes.choices.map((c) => ({
        label: `${c.label} (${c.count})`,
        selected: c.selected,
        onPress: () => setPick({ filter: pick.filter, scope: c.key }),
      })),
    ]);
  }, [scopes, pick, setPick]);

  const scopeLabel = scopes ? scopes.choices.find((c) => c.selected)?.label ?? 'Any' : null;

  return {
    /** The filter's row in the sheet, or nothing while no tracker is connected. */
    offered: choices.length > 0,
    marks,
    chip,
    scopeNoun: scopes?.noun ?? null,
    scopeLabel,
    openTrackers,
    openScope: pickScope,
  };
}
