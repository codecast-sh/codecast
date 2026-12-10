// The Filter menu's counts. A row's ⇧ preview is how many of the rows the
// menu counts would pass after ⇧-clicking it: the same toggle the click makes
// (toggleTermList, include polarity) judged by the same predicate the list
// filters with (chipFilterOpts + chipMatchesSession), so the preview and the
// list after the click cannot disagree.
import { chipFilterOpts, chipMatchesSession, type InboxSession } from "./inboxStore";
import { chipBucketFilters, chipProjectFilters, toggleTermList, writeBucketTerms, writeProjectTerms, type ChipFilterFields, type FilterAxis } from "./filterTerms";

/** A term a menu row stands for: a label id, or a project-axis key with the folder it resolves to. */
export type FilterTermRef = { axis: FilterAxis; id: string; path?: string | null };

type FilterState = Parameters<typeof chipFilterOpts>[0];

/** The filter fields after a ⇧-click on `term`: added as an include, or
 *  removed when it already is one (an exclusion flips to an include). */
export function toggledFilterState<S extends FilterState>(state: S, term: FilterTermRef): S {
  const next = { ...state } as S & ChipFilterFields;
  if (term.axis === "label") writeBucketTerms(next, toggleTermList(chipBucketFilters(state), { id: term.id, exclude: false }));
  else writeProjectTerms(next, toggleTermList(chipProjectFilters(state), { id: term.id, path: term.path ?? null, exclude: false }));
  return next;
}

/** How many of `rows` pass the filter `state` holds. */
export function countFilterMatches(rows: readonly InboxSession[], state: FilterState, bucketByConv: Record<string, string | undefined>): number {
  const opts = chipFilterOpts(state, bucketByConv);
  let n = 0;
  for (const s of rows) if (chipMatchesSession(s, opts)) n++;
  return n;
}

/** How many of `rows` would pass after ⇧-clicking `term`. */
export function previewFilterCount(
  rows: readonly InboxSession[],
  state: FilterState,
  bucketByConv: Record<string, string | undefined>,
  term: FilterTermRef,
): number {
  return countFilterMatches(rows, toggledFilterState(state, term), bucketByConv);
}
