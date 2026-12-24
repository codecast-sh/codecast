import { useMemo } from "react";
import { Folder, Plug } from "lucide-react";
import type { ListFilterDef } from "../components/GenericListView";
import type { KanbanLane } from "../components/tasks/KanbanView";
import { TrackerIcon } from "../components/tasks/TrackerIcon";
import { useT } from "./useI18n";
import { useWorkspaceCollection } from "./useWorkspaceCollection";
import {
  CODECAST_TRACKER, REMOVED_PROJECT, compareTrackers, mixesTrackers, parseTrackerFilter, trackerCounts, trackerOf, trackerScopeCounts, trackerScopeNoun, trackerScopes, unlistedPlaceLabel, usedTrackers,
  type TrackerSource, type TrackerTask,
} from "../lib/taskTracker";
import { TRACKER_ORDER, trackerName } from "../lib/trackerLook";

/** What the page reads of a source. The server stamps a source on every webhook and sync, and none of that may redraw the list. */
const sourceSig = (s: TrackerSource) => `${s.provider}|${s.kind ?? ""}|${s.external_id}|${s.name ?? ""}`;

/**
 * Everything the Tasks page knows about trackers, in one place: which ones this
 * workspace uses, the Tracker filter (and the scope filter that narrows one
 * tracker to a repository, team or project), whether rows name their tracker,
 * and the lanes a board grouped by tracker draws.
 *
 * Which trackers are offered is decided from what the workspace holds: a
 * source of that provider (paused included) or any task that still carries it.
 * Both come from the active workspace's own collections, so a switch changes
 * the answer with the workspace, a disconnected source whose tasks remain keeps
 * its tracker, and a cold cache offers nothing until rows or sources arrive. A
 * list scoped to one project or role reads its rows alone, because a source
 * belongs to a project and another project's source is no place to look here.
 * A value already chosen (a saved view, a link) is always listed and shown,
 * used or not, so it can be cleared.
 */
export function useTrackerFilter({ rows, counted, filtered, trackerFilter, scope, grouped, scoped, setParam }: {
  /** The list's rows before any filter: what decides which trackers exist. */
  rows: TrackerTask[];
  /** The rows after Source but before the tracker choice: what the counts count. */
  counted: TrackerTask[];
  /** The rows the list shows (after every filter): what decides whether they mix. */
  filtered: TrackerTask[];
  trackerFilter: string;
  scope: string;
  /** The list or board is grouped by tracker. */
  grouped: boolean;
  scoped: boolean;
  setParam: (updates: Record<string, string>) => void;
}) {
  const t = useT();
  const allSources = useWorkspaceCollection<TrackerSource>("issueSyncSources", sourceSig);
  const sources = useMemo(() => (scoped ? [] : allSources), [scoped, allSources]);
  const trackers = useMemo(() => usedTrackers(rows, sources, TRACKER_ORDER), [rows, sources]);
  const picked = useMemo(() => parseTrackerFilter(trackerFilter), [trackerFilter]);
  const single = picked.length === 1 ? picked[0] : "";

  const defs = useMemo<ListFilterDef[]>(() => {
    const out: ListFilterDef[] = [];
    if (trackers.length === 0 && picked.length === 0) return out;
    const counts = trackerCounts(counted);
    const ids = [...new Set([...trackers, ...picked])].sort((a, b) => compareTrackers(TRACKER_ORDER, a, b));
    out.push({
      key: "tracker", label: t("Tracker"), icon: <Plug className="w-3 h-3" />, value: trackerFilter, multi: true,
      options: [
        { key: "", label: t("Any") },
        ...ids.map((id) => ({ key: id, label: trackerName(id), face: <TrackerIcon id={id} className="w-3.5 h-3.5" />, count: counts[id] || 0 })),
      ],
      onChange: (v: string) => {
        const next = parseTrackerFilter(v);
        // The scope belongs to one tracker: it stays only while that one is the only pick.
        setParam({ tracker: v, ...(next.length === 1 && next[0] === single ? {} : { tracker_scope: "" }) });
      },
    });
    const placeName = (label: string) => (label === REMOVED_PROJECT ? t(REMOVED_PROJECT) : label);
    const places = single ? trackerScopes(rows, sources, single) : [];
    if (single && (places.length > 0 || scope)) {
      const byPlace = trackerScopeCounts(counted, single);
      const known = new Set(places.map((p) => p.key));
      out.push({
        key: "tracker_scope", label: t(trackerScopeNoun(sources, single)), icon: <Folder className="w-3 h-3" />, value: scope,
        options: [
          { key: "", label: t("Any") },
          // A scope the rows no longer record still lists, so it can be cleared.
          ...(scope && !known.has(scope) ? [{ key: scope, label: placeName(unlistedPlaceLabel(rows, single, scope)) }] : []),
          ...places.map((p) => ({ key: p.key, label: placeName(p.label), count: byPlace[p.key] || 0 })),
        ],
        onChange: (v: string) => setParam({ tracker_scope: v }),
      });
    }
    return out;
  }, [trackers, picked, single, counted, rows, sources, trackerFilter, scope, setParam, t]);

  // True: the list mixes trackers, so every row names its own. False: the group
  // header or the one picked tracker already says it. Unset leaves rows as they
  // always were: rows that happen to share a tracker keep a synced row's mark,
  // because nothing else on the screen names it.
  const rowIcons = useMemo(
    () => (grouped || picked.length === 1 ? false : mixesTrackers(filtered) || undefined),
    [grouped, picked.length, filtered],
  );

  // A board grouped by tracker: one lane per tracker holding a card, in the
  // shared provider order. Only codecast's own lane can start a task.
  const lanes = useMemo<KanbanLane[] | undefined>(() => {
    if (!grouped) return undefined;
    const present = [...new Set(filtered.map(trackerOf))].sort((a, b) => compareTrackers(TRACKER_ORDER, a, b));
    return present.map((id) => ({
      key: id,
      label: trackerName(id),
      icon: <TrackerIcon id={id} className="w-3.5 h-3.5" />,
      canAdd: id === CODECAST_TRACKER,
    }));
  }, [grouped, filtered]);

  // Codecast's own rows are what a new task joins: with them filtered out it would vanish as it is made.
  const canAdd = picked.length === 0 || picked.includes(CODECAST_TRACKER);

  return { trackers, defs, rowIcons, lanes, canAdd };
}
