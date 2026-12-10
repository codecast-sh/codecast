// The inbox filter as term lists on two axes. The label axis holds label ids;
// the project axis holds every other kind, told apart by key prefix
// (projectAxisNoun): workspace `ws:`, project `pj:`, machine `mc:`, priority
// `pr:`, and a bare folder name. Each axis is stored as a head (the
// single-chip fields older readers know: activeBucketFilter, label inheritance
// on create, compose seeding) plus a tail of ⇧-added terms, and every term,
// heads included, carries its own exclude flag. A leaf (no store imports) so
// the store, the panel and the phone share one predicate.
import { projectAxisNoun } from "./workProjects";

/** One filter term: a label id or project-axis key, and its polarity. */
export type BucketFilterTerm = { id: string; exclude: boolean };
/** A project-axis term also keeps the folder it resolved to, so a focused folder can seed new sessions. */
export type ProjectFilterTerm = BucketFilterTerm & { path: string | null };

/** The kinds a term can be. Include terms of one kind OR together; kinds AND. */
export type FilterKind = "label" | "workspace" | "project" | "machine" | "priority" | "folder";
export type FilterAxis = "label" | "project";

export function filterTermKind(axis: FilterAxis, id: string): FilterKind {
  return axis === "label" ? "label" : projectAxisNoun(id);
}

/** The fields the filter is stored in, on the store and its drafts. */
export type ChipFilterFields = {
  activeBucketFilter?: string | null;
  bucketFilterExclude?: boolean;
  extraBucketFilters?: readonly BucketFilterTerm[];
  activeProjectFilter?: string | null;
  activeProjectPath?: string | null;
  projectFilterExclude?: boolean;
  extraProjectFilters?: readonly ProjectFilterTerm[];
};

/** The label axis as one list (head first). */
export function chipBucketFilters(state: Pick<ChipFilterFields, "activeBucketFilter" | "bucketFilterExclude" | "extraBucketFilters">): BucketFilterTerm[] {
  if (!state.activeBucketFilter) return [];
  return [{ id: state.activeBucketFilter, exclude: !!state.bucketFilterExclude }, ...(state.extraBucketFilters ?? [])];
}

/** The project axis as one list (head first). */
export function chipProjectFilters(state: Pick<ChipFilterFields, "activeProjectFilter" | "activeProjectPath" | "projectFilterExclude" | "extraProjectFilters">): ProjectFilterTerm[] {
  if (!state.activeProjectFilter) return [];
  return [
    { id: state.activeProjectFilter, path: state.activeProjectPath ?? null, exclude: !!state.projectFilterExclude },
    ...(state.extraProjectFilters ?? []),
  ];
}

/** Whether a positive (include) label filter is up: the label a new session is filed under. */
export function includedBucketFilter(state: Pick<ChipFilterFields, "activeBucketFilter" | "bucketFilterExclude">): string | null {
  return state.bucketFilterExclude ? null : state.activeBucketFilter ?? null;
}

/** The project-axis head when it is an include: the folder or project a new session starts in. */
export function includedProjectFilter(state: Pick<ChipFilterFields, "activeProjectFilter" | "activeProjectPath" | "projectFilterExclude">): { name: string | null; path: string | null } {
  return state.projectFilterExclude ? { name: null, path: null } : { name: state.activeProjectFilter ?? null, path: state.activeProjectPath ?? null };
}

/** Whether any term is up on either axis. */
export function hasChipFilter(state: Pick<ChipFilterFields, "activeBucketFilter" | "activeProjectFilter">): boolean {
  return !!(state.activeBucketFilter || state.activeProjectFilter);
}

/** Write a whole label list into the stored fields (an empty list clears the axis). */
export function writeBucketTerms(draft: ChipFilterFields, terms: readonly BucketFilterTerm[]): void {
  const [head, ...rest] = terms;
  draft.activeBucketFilter = head?.id ?? null;
  draft.bucketFilterExclude = !!head?.exclude;
  // Plain copies: a snapshot of these lands in history.pushState, which structured-clones.
  draft.extraBucketFilters = rest.map((t) => ({ id: t.id, exclude: !!t.exclude }));
}

/** Write a whole project-axis list into the stored fields (an empty list clears the axis). */
export function writeProjectTerms(draft: ChipFilterFields, terms: readonly ProjectFilterTerm[]): void {
  const [head, ...rest] = terms;
  draft.activeProjectFilter = head?.id ?? null;
  draft.activeProjectPath = head?.path ?? null;
  draft.projectFilterExclude = !!head?.exclude;
  draft.extraProjectFilters = rest.map((t) => ({ id: t.id, path: t.path ?? null, exclude: !!t.exclude }));
}

/** One ⇧-click over a term list: the same id and polarity removes it, the
 *  same id with the other polarity flips it in place, a new id appends. */
export function toggleTermList<T extends BucketFilterTerm>(terms: readonly T[], term: T): T[] {
  const at = terms.findIndex((t) => t.id === term.id);
  if (at < 0) return [...terms, term];
  if (!!terms[at].exclude === !!term.exclude) return terms.filter((_, i) => i !== at);
  return terms.map((t, i) => (i === at ? term : t));
}

/**
 * Does a session pass one axis's terms? `keys` is what the session answers to
 * on that axis: its one label, or its project-axis keys (projectAxisKeys:
 * folder, project, machine, workspace, every Top N it falls in). Any matching
 * exclude rules it out. Each kind with include terms needs one of them to
 * match (OR within a kind), and every such kind must (AND across kinds), so
 * billing + gateway is either folder while billing + Top 3 is both. An empty
 * list passes everything.
 */
export function passesFilterTerms(terms: readonly BucketFilterTerm[] | undefined, keys: string | undefined | readonly string[]): boolean {
  if (!terms?.length) return true;
  const has = (id: string) => (typeof keys === "string" || keys === undefined ? id === keys : keys.includes(id));
  const included = new Map<FilterKind, boolean>();
  for (const term of terms) {
    const hit = has(term.id);
    if (term.exclude) {
      if (hit) return false;
      continue;
    }
    const kind = projectAxisNoun(term.id);
    included.set(kind, (included.get(kind) ?? false) || hit);
  }
  for (const ok of included.values()) if (!ok) return false;
  return true;
}
