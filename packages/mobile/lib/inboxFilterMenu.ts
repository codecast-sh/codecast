// The phone inbox's Filter menu: the desktop's sections (LabelChipsRow / LabelChipsPopover)
// as rows, each with the count of cards the list would hold after picking it.
// The phone picks one term at a time and a pick replaces the whole filter, so
// a row's count is the shared predicate run over that one term
// (store/filterPreview pickFilterCount), the same call the title's count
// makes once the row is picked: the two cannot disagree. Both count cards
// with the list's nested-session rescue (`subsByParent`). No React Native here, so
// lib/inboxFilterMenu.test.ts reads the menu the phone draws.
import {
  useInboxStore, computeChipCounts, chipBucketFilters, chipProjectFilters, priorityChipRows, projectOfFromState,
  type BucketItem, type InboxSession,
} from '@codecast/web/store/inboxStore';
import type { InboxViewMode } from '@codecast/web/store/clientPrefsTypes';
import { pickFilterCount, type FilterTermRef, type NestedRows } from '@codecast/web/store/filterPreview';
import { priorityMenuRows, type PriorityRankOf } from '@codecast/web/store/priorityChips';
import { axisKeyShowsCount, machineIdOfChipKey, projectAxisNoun, workProjectIdOfChipKey, workspaceMenuKeys } from '@codecast/web/store/workProjects';
import { folderShortList } from '@codecast/web/lib/railFolderFilter';

type FilterState = Parameters<typeof pickFilterCount>[1];

export type FilterMenuRow = { term: FilterTermRef; count: number; selected: boolean };
export type FilterMenuHeading = 'Workspaces' | 'Projects' | 'Folders' | 'Machines' | 'Priorities' | 'Labels';
/** `more`: folders past the short list; `empty`: labels with nothing in them, both one tap away. */
export type FilterMenuSection = { heading: FilterMenuHeading; rows: FilterMenuRow[]; more?: number; empty?: number };

export type FilterPill = {
  term: FilterTermRef;
  count: number;
  showCount: boolean;
  selected: boolean;
  excluded: boolean;
};

/** Whether a view mode is one of the two flat sorts (recent / time), matching web's InboxViewPicker. */
export function isSortViewMode(mode: InboxViewMode): boolean {
  return mode === 'recent' || mode === 'time';
}

/** Partition available InboxViewModes into Sort by and Group by lists, in web's exact order. */
export function inboxPickerOptions(modes: readonly InboxViewMode[]): { sorts: InboxViewMode[]; groups: InboxViewMode[] } {
  return {
    sorts: modes.filter(isSortViewMode),
    groups: modes.filter((m) => !isSortViewMode(m)),
  };
}

type ShowState = { showFavorites?: boolean; clientState?: { ui?: { inbox_scope?: string } } };

/** The Show settings that widen the list, as the face names them (the
 *  desktop rail's `shown`): the team's sessions while that scope is on, except
 *  on the Favorites shelf, which has no team scope. */
export function filterShown(state: ShowState): string[] {
  return !state.showFavorites && state.clientState?.ui?.inbox_scope === 'team' ? ["Team's sessions"] : [];
}

/** Whether any filter is on: a term, or a Show setting that widens the list. */
export function filterOn(state: FilterState & ShowState): boolean {
  return !!state.activeBucketFilter || !!state.activeProjectFilter || filterShown(state).length > 0;
}

/** ⊗ and "All sessions": every term off and the team scope back to the
 *  viewer's own, as the desktop's clearFilter does. */
export function clearFilter(): void {
  const st = useInboxStore.getState();
  st.setActiveBucketFilter(null);
  st.setActiveProjectFilter(null);
  if (filterShown(st as never).length) st.updateClientUI({ inbox_scope: 'mine' } as never);
}

/** Every filter field the matcher reads (each term, its exclusion, a
 *  folder's path), as one string: what a memo of the matcher keys on. */
export function filterSig(state: FilterState): string {
  return JSON.stringify([chipBucketFilters(state), chipProjectFilters(state)]);
}

/**
 * The menu's sections in the desktop's order: Workspaces (every one the
 * viewer is in, once there are two), Projects, Folders (the short list, or all of them),
 * Machines (the viewer's named ones, once there are two), Priorities (Top
 * 3/5/10 while any workspace has them on and something ranks there), Labels
 * (empty ones folded). A term in the filter always shows in its section.
 */
export function filterMenuSections(input: {
  state: FilterState & { buckets?: Record<string, BucketItem>; teams?: ReadonlyArray<{ _id?: unknown }> | null; currentUser?: { _id?: unknown } | null };
  /** The cards the list counts: placed questions and active sessions. */
  countRows: readonly InboxSession[];
  bucketByConv: Record<string, string | undefined>;
  /** The sessions nested under each card, whose match keeps the card. */
  subsByParent: NestedRows;
  labels: readonly BucketItem[];
  namedMachine: (deviceId: string) => boolean;
  /** Top N: the viewer's rank resolver while any workspace has priorities on (a card's best among its nested rows). */
  priorityRankOf?: PriorityRankOf;
  allFolders?: boolean;
  showEmptyLabels?: boolean;
}): FilterMenuSection[] {
  const { state, countRows, bucketByConv, subsByParent } = input;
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
    return { term, count: pickFilterCount(countRows, state, bucketByConv, subsByParent, term), selected: inFilter.has(id) };
  };

  const workspaces = workspaceMenuKeys(counts.workspaceCounts, state.teams, state.currentUser?._id ? String(state.currentUser._id) : null, projectTerms);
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
    return { term, count: pickFilterCount(countRows, state, bucketByConv, subsByParent, term), selected: labelSelected.has(b._id) };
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

/**
 * The horizontal pill strip for the phone inbox, mirroring web's LabelChipsRow:
 * 1. Non-empty (or currently active) manual labels in sortLabels order.
 * 2. Auto-derived projects and folders (`projectCounts`).
 * 3. Any active workspace, machine, or Top N term pinned into the row while active.
 * `popoverOnlyCount` counts items that live in the "+N" menu instead of the row
 * (empty labels + inactive workspaces/machines/Top N), matching web's "+N" pill.
 */
export function filterRowPills(input: {
  state: FilterState & { buckets?: Record<string, BucketItem>; teams?: ReadonlyArray<{ _id?: unknown }> | null; currentUser?: { _id?: unknown } | null };
  countRows: readonly InboxSession[];
  bucketByConv: Record<string, string | undefined>;
  labels: readonly BucketItem[];
  namedMachine: (deviceId: string) => boolean;
  priorityRankOf?: PriorityRankOf;
}): { pills: FilterPill[]; popoverOnlyCount: number } {
  const { state, countRows, bucketByConv } = input;
  const counts = computeChipCounts([...countRows], bucketByConv, projectOfFromState(state as never));
  const labelTerms = chipBucketFilters(state);
  const projectTerms = chipProjectFilters(state);
  const labelTermMap = new Map(labelTerms.map((t) => [t.id, t]));
  const projectTermMap = new Map(projectTerms.map((t) => [t.id, t]));

  const pills: FilterPill[] = [];
  let emptyLabels = 0;
  for (const b of input.labels) {
    const count = counts.bucketCounts[b._id] || 0;
    const term = labelTermMap.get(b._id);
    if (count > 0 || term) {
      pills.push({
        term: { axis: 'label', id: b._id },
        count,
        showCount: true,
        selected: !!term,
        excluded: !!term?.exclude,
      });
    } else {
      emptyLabels++;
    }
  }

  const wsCountMap = new Map(counts.workspaceCounts);
  const workspaces: Array<[string, number]> = workspaceMenuKeys(
    counts.workspaceCounts,
    state.teams,
    state.currentUser?._id ? String(state.currentUser._id) : null,
    projectTerms,
  ).map((k) => [k, wsCountMap.get(k) ?? 0]);
  const namedMachines = counts.machineCounts.filter(([k]) => input.namedMachine(machineIdOfChipKey(k)!));
  const machines = namedMachines.length > 1 ? namedMachines : [];
  const priorities = priorityMenuRows(input.priorityRankOf ? priorityChipRows(countRows, input.priorityRankOf) : [], projectTerms);
  const extraAxis = [...machines, ...priorities, ...workspaces];

  const seenAxis = new Set<string>();
  const pushAxis = (id: string, count: number) => {
    if (seenAxis.has(id)) return;
    seenAxis.add(id);
    const term = projectTermMap.get(id);
    pills.push({
      term: { axis: 'project', id, path: projectAxisNoun(id) === 'folder' ? counts.projectPathByName[id] || null : null },
      count,
      showCount: axisKeyShowsCount(id),
      selected: !!term,
      excluded: !!term?.exclude,
    });
  };

  for (const [id, count] of counts.projectCounts) pushAxis(id, count);
  let inactivePopoverOnly = 0;
  for (const [id, count] of extraAxis) {
    if (projectTermMap.has(id)) pushAxis(id, count);
    else inactivePopoverOnly++;
  }
  // Keep any active project-axis term visible even if countRows has 0 matches right now.
  for (const t of projectTerms) {
    if (!seenAxis.has(t.id)) pushAxis(t.id, 0);
  }

  return { pills, popoverOnlyCount: emptyLabels + inactivePopoverOnly };
}
