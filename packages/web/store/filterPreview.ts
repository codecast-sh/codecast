// The Filter menu's counts, in CARDS as the list draws them. A row's total is
// how many cards the list holds after a plain click on it (that term alone);
// its ⇧ preview, how many after ⇧-clicking it (the same toggle the click
// makes, toggleTermList, include polarity). Both run the list's own rule:
// the predicate it filters with (chipFilterOpts + chipMatchesSession) and its
// nested-session rescue (chipFilterSection: a card stays when a session
// nested under it matches), so no count can disagree with the list after the
// click. No React here: the phone counts through these too.
import { chipFilterOpts, chipFilterSection, chipMatchesSession, type InboxSession } from "./inboxStore";
import { chipBucketFilters, chipProjectFilters, toggleTermList, writeBucketTerms, writeProjectTerms, type ChipFilterFields, type FilterAxis } from "./filterTerms";

/** A term a menu row stands for: a label id, or a project-axis key with the folder it resolves to. */
export type FilterTermRef = { axis: FilterAxis; id: string; path?: string | null };

/** The sessions nested under each card (placeInboxRows' subsByParent), whose match keeps the card. */
export type NestedRows = ReadonlyMap<string, readonly InboxSession[]>;

type FilterState = Parameters<typeof chipFilterOpts>[0];

/** The filter fields after a ⇧-click on `term`: added as an include, or
 *  removed when it already is one (an exclusion flips to an include). */
export function toggledFilterState<S extends FilterState>(state: S, term: FilterTermRef): S {
  const next = { ...state } as S & ChipFilterFields;
  if (term.axis === "label") writeBucketTerms(next, toggleTermList(chipBucketFilters(state), { id: term.id, exclude: false }));
  else writeProjectTerms(next, toggleTermList(chipProjectFilters(state), { id: term.id, path: term.path ?? null, exclude: false }));
  return next;
}

/** The state with no filter at all. */
export function clearedFilterState<S extends FilterState>(state: S): S {
  return { ...state, activeBucketFilter: null, bucketFilterExclude: false, extraBucketFilters: [], activeProjectFilter: null, activeProjectPath: null, projectFilterExclude: false, extraProjectFilters: [] };
}

/** How many cards of `rows` the list draws under the filter `state` holds. */
export function countFilterMatches(rows: readonly InboxSession[], state: FilterState, bucketByConv: Record<string, string | undefined>, subsByParent: NestedRows): number {
  const opts = chipFilterOpts(state, bucketByConv);
  if (!opts.projectFilters?.length && !opts.bucketFilters?.length) return rows.length;
  return chipFilterSection(rows, subsByParent, (s) => chipMatchesSession(s, opts)).length;
}

/** How many cards the list draws after a plain click on `term` (it alone is the filter). */
export function pickFilterCount(rows: readonly InboxSession[], state: FilterState, bucketByConv: Record<string, string | undefined>, subsByParent: NestedRows, term: FilterTermRef): number {
  return countFilterMatches(rows, toggledFilterState(clearedFilterState(state), term), bucketByConv, subsByParent);
}

/** How many cards the list draws after ⇧-clicking `term`. */
export function previewFilterCount(rows: readonly InboxSession[], state: FilterState, bucketByConv: Record<string, string | undefined>, subsByParent: NestedRows, term: FilterTermRef): number {
  return countFilterMatches(rows, toggledFilterState(state, term), bucketByConv, subsByParent);
}
