// The phone inbox's Filter menu: the desktop's sections (store/RailFilterMenu)
// as rows, each with the count of cards the list would hold after picking it.
// The phone picks one term at a time and a pick replaces the whole filter, so
// a row's count is the shared predicate run over that one term
// (store/filterPreview countFilterMatches), the same call the title's count
// makes once the row is picked: the two cannot disagree. No React Native
// here, so lib/inboxFilterMenu.test.ts reads the menu the phone draws.
import {
  computeChipCounts, chipBucketFilters, chipProjectFilters, priorityChipRows, projectOfFromState,
  type BucketItem, type InboxSession,
} from '@codecast/web/store/inboxStore';
import { countFilterMatches, toggledFilterState, type FilterTermRef } from '@codecast/web/store/filterPreview';
import { priorityMenuRows, type PriorityRankOf } from '@codecast/web/store/priorityChips';
import { machineIdOfChipKey, projectAxisNoun, workProjectIdOfChipKey, workspaceRefOfChipKey } from '@codecast/web/store/workProjects';
import { folderShortList } from '@codecast/web/lib/railFolderFilter';

type FilterState = Parameters<typeof countFilterMatches>[1];

export type FilterMenuRow = { term: FilterTermRef; count: number; selected: boolean };
export type FilterMenuHeading = 'Workspaces' | 'Projects' | 'Folders' | 'Machines' | 'Priorities' | 'Labels';
/** `more`: folders past the short list; `empty`: labels with nothing in them, both one tap away. */
export type FilterMenuSection = { heading: FilterMenuHeading; rows: FilterMenuRow[]; more?: number; empty?: number };

/** The state with no filter at all. */
export function clearedFilterState<S extends FilterState>(state: S): S {
  return { ...state, activeBucketFilter: null, bucketFilterExclude: false, extraBucketFilters: [], activeProjectFilter: null, activeProjectPath: null, projectFilterExclude: false, extraProjectFilters: [] };
}

/** How many of `rows` the list holds once `term` is picked (it alone is the filter). */
export function pickCount(rows: readonly InboxSession[], state: FilterState, bucketByConv: Record<string, string | undefined>, term: FilterTermRef): number {
  return countFilterMatches(rows, toggledFilterState(clearedFilterState(state), term), bucketByConv);
}

/** Whether any filter is on. */
export function filterOn(state: FilterState): boolean {
  return !!state.activeBucketFilter || !!state.activeProjectFilter;
}

/**
 * The menu's sections in the desktop's order: Workspaces (once sessions span
 * more than one), Projects, Folders (the short list, or all of them),
 * Machines (the viewer's named ones, once there are two), Priorities (Top
 * 3/5/10 while any workspace has them on and something ranks there), Labels
 * (empty ones folded). A term in the filter always shows in its section.
 */
export function filterMenuSections(input: {
  state: FilterState & { buckets?: Record<string, BucketItem> };
  /** The cards the list counts: placed questions and active sessions. */
  countRows: readonly InboxSession[];
  bucketByConv: Record<string, string | undefined>;
  labels: readonly BucketItem[];
  namedMachine: (deviceId: string) => boolean;
  /** Top N: the viewer's rank resolver while any workspace has priorities on (a card's best among its nested rows). */
  priorityRankOf?: PriorityRankOf;
  allFolders?: boolean;
  showEmptyLabels?: boolean;
}): FilterMenuSection[] {
  const { state, countRows, bucketByConv } = input;
  const counts = computeChipCounts([...countRows], bucketByConv, projectOfFromState(state as never));
  const projectTerms = chipProjectFilters(state);
  const labelTerms = chipBucketFilters(state);
  const inFilter = new Set(projectTerms.map((t) => t.id));
  const keep = (keys: string[], kind: ReturnType<typeof projectAxisNoun>) => {
    for (const t of projectTerms) if (!keys.includes(t.id) && projectAxisNoun(t.id) === kind) keys.push(t.id);
    return keys;
  };
  const axisRow = (id: string): FilterMenuRow => {
    const term: FilterTermRef = { axis: 'project', id, path: projectAxisNoun(id) === 'folder' ? counts.projectPathByName[id] || null : null };
    return { term, count: pickCount(countRows, state, bucketByConv, term), selected: inFilter.has(id) };
  };

  const workspaces = counts.workspaceCounts.length > 1 || projectTerms.some((t) => workspaceRefOfChipKey(t.id))
    ? keep(counts.workspaceCounts.map(([k]) => k), 'workspace') : [];
  const projects = keep(counts.projectCounts.filter(([k]) => workProjectIdOfChipKey(k)).map(([k]) => k), 'project');
  const folders = counts.projectCounts.filter(([k]) => !workProjectIdOfChipKey(k));
  const shortFolders = keep(folderShortList(folders, counts.projectActivity), 'folder');
  const folderKeys = input.allFolders ? keep(folders.map(([k]) => k), 'folder') : shortFolders;
  const named = counts.machineCounts.filter(([k]) => input.namedMachine(machineIdOfChipKey(k)!));
  const machines = named.length > 1 ? keep(named.map(([k]) => k), 'machine') : keep([], 'machine');
  const priorities = priorityMenuRows(input.priorityRankOf ? priorityChipRows(countRows, input.priorityRankOf) : [], projectTerms).map(([k]) => k);

  const labelSelected = new Set(labelTerms.map((t) => t.id));
  const labelRows = input.labels.map((b): FilterMenuRow => {
    const term: FilterTermRef = { axis: 'label', id: b._id };
    return { term, count: pickCount(countRows, state, bucketByConv, term), selected: labelSelected.has(b._id) };
  });
  const full = labelRows.filter((r) => (counts.bucketCounts[r.term.id] || 0) > 0 || r.selected);
  const empty = labelRows.length - full.length;

  const sections: FilterMenuSection[] = [
    { heading: 'Workspaces', rows: workspaces.map(axisRow) },
    { heading: 'Projects', rows: projects.map(axisRow) },
    { heading: 'Folders', rows: folderKeys.map(axisRow), ...(!input.allFolders && folders.length > shortFolders.length ? { more: folders.length - shortFolders.length } : {}) },
    { heading: 'Machines', rows: machines.map(axisRow) },
    { heading: 'Priorities', rows: priorities.map(axisRow) },
    { heading: 'Labels', rows: input.showEmptyLabels ? labelRows : full, ...(empty > 0 ? { empty } : {}) },
  ];
  return sections.filter((s) => s.rows.length > 0 || s.more || s.empty);
}
