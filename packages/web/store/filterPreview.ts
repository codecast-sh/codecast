// The filter state a Filter menu row's click leaves: a plain click picks its
// term alone (clearedFilterState then toggledFilterState), a ⇧-click toggles
// it (toggleTermList, include polarity). The web rail counts the cards its
// view draws under that state (GlobalSessionPanel cardsFor); the phone counts
// its list's rows under it with countFilterMatches, the list's own rule (the
// predicate, chipFilterOpts + chipMatchesSession, and the nested-session
// rescue, chipFilterSection). No React here.
import { chipFilterOpts, chipFilterSection, chipMatchesSession, type InboxSession } from "./inboxStore";
import { chipBucketFilters, chipProjectFilters, toggleTermList, writeBucketTerms, writeProjectTerms, type ChipFilterFields, type FilterAxis } from "./filterTerms";

/** A term a menu row stands for: a label id, or a project-axis key with the folder it resolves to. */
export type FilterTermRef = { axis: FilterAxis; id: string; path?: string | null };

/** The sessions nested under each card (placeInboxRows' subsByParent), whose match keeps the card. */
export type NestedRows = ReadonlyMap<string, readonly InboxSession[]>;

/** The store fields a filter reads (chipFilterOpts). */
export type FilterState = Parameters<typeof chipFilterOpts>[0];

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

/** How many cards the filter in `state` keeps off the list: what clearing it
 *  adds, counted by `cardsFor` (the calls that draw the list). 0 with no term on. */
export function hiddenByFilter(state: FilterState, cardsFor: (state: FilterState) => number): number {
  if (!chipProjectFilters(state).length && !chipBucketFilters(state).length) return 0;
  return Math.max(0, cardsFor(clearedFilterState(state)) - cardsFor(state));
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
