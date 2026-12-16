// /priorities across every workspace the viewer belongs to, as pure functions
// over the list's rows: the sections each grouping draws, the page's controls
// (chips, Group by, headings), the header count and where drag to rank works.
// Within one person in one workspace the order is lib/priorities ownerGroups;
// lib/priorityFilters narrows the rows and gives the other sorts. Completed
// priorities never list here: lib/priorityTimeline draws them below.
import { ownerGroups, type OwnerGroup, type PriorityRow } from "./priorities";
import { weightedRank } from "../store/priorityOrder";
import { DEFAULT_FILTERS, DEFAULT_SORT, effectiveHidden, filterRows, isCompleted, isOpen, isSleeping, noKinds, pageRows, sortRows, type KindsOf, type PriorityFilters, type PrioritySort } from "./priorityFilters";

export type GroupBy = "workspace_person" | "person_workspace" | "workspace" | "none";

export const DEFAULT_GROUP_BY: GroupBy = "workspace_person";

export const GROUP_BY_LABEL: Record<GroupBy, string> = {
  workspace_person: "Workspace, then person",
  person_workspace: "Person, then workspace",
  workspace: "Workspace",
  none: "None",
};
const GROUP_BYS: readonly GroupBy[] = ["workspace_person", "person_workspace", "workspace", "none"];

export type SectionOptions = {
  /** The workspace key the viewer has open (`team:<id>`, or `user:<id>` for personal, never null for it): its section comes first. */
  activeWorkspace: string | null;
  /** Workspace keys the viewer turned off; ignored while the page holds one workspace. */
  hidden: readonly string[];
  /** Team workspaces' names by key; a missing key reads as the key, and `user:` is always "Personal". */
  workspaceNames: Readonly<Record<string, string>>;
  /** Ranks each workspace's priorities move down this hour, which a mod publishes (store/priorityOrder publishedHandicaps); absent or null: none. */
  handicaps?: Readonly<Record<string, number>> | null;
};

/** A row in Workspace grouping, with its place in its owner's list (null for a done or set-aside one a status filter lists); its owner is `row.owner`. */
export type RankedRow = { row: PriorityRow; rank: number | null };

/** Each person's `active` is in rank order; `sleeping` is the Sleeping fold, `past` the Stashed fold (stashed and quiet). */
export type WorkspacePersonSection = { key: string; name: string; people: OwnerGroup[] };
export type PersonWorkspaceSection = {
  user_id: string;
  owner: string;
  mine: boolean;
  workspaces: Array<{ key: string; name: string; active: PriorityRow[]; sleeping: PriorityRow[]; past: PriorityRow[] }>;
};
export type WorkspaceSection = { key: string; name: string; active: RankedRow[]; sleeping: PriorityRow[]; past: PriorityRow[] };

export type Sections =
  | { groupBy: "workspace_person"; sections: WorkspacePersonSection[] }
  | { groupBy: "person_workspace"; sections: PersonWorkspaceSection[] }
  | { groupBy: "workspace"; sections: WorkspaceSection[] }
  /** One section holding every workspace's rows, drawn with no heading. */
  | { groupBy: "none"; sections: WorkspaceSection[] };

export function workspaceLabel(key: string, workspaceNames: Readonly<Record<string, string>>): string {
  return key.startsWith("user:") ? "Personal" : workspaceNames[key] ?? key;
}

/** The rows a page draws: merged ones never, hidden workspaces' never. */
function shownRows(rows: readonly PriorityRow[], hidden: readonly string[]): PriorityRow[] {
  const off = effectiveHidden(rows, hidden);
  return pageRows(rows).filter((r) => !off.includes(r.workspace));
}

/** Each workspace's rows, the active workspace first, then by name (case-insensitive). */
function byWorkspace(rows: readonly PriorityRow[], opts: Omit<SectionOptions, "hidden">): Array<{ key: string; name: string; rows: PriorityRow[] }> {
  const groups = new Map<string, PriorityRow[]>();
  for (const r of rows) {
    const g = groups.get(r.workspace);
    if (g) g.push(r);
    else groups.set(r.workspace, [r]);
  }
  return [...groups]
    .map(([key, rows]) => ({ key, name: workspaceLabel(key, opts.workspaceNames), rows }))
    .sort((a, b) =>
      Number(b.key === opts.activeWorkspace) - Number(a.key === opts.activeWorkspace)
      || a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
      || a.key.localeCompare(b.key));
}

/**
 * A stored Group by as the page uses it. It reads as the default when it is
 * unknown, when no teammate's priority is shown (Group by is not on the page
 * to change it back), and for Person then workspace with one workspace shown.
 */
export function effectiveGroupBy(pref: unknown, shown: { workspaces: number; teammates: boolean }): GroupBy {
  const groupBy = GROUP_BYS.find((g) => g === pref) ?? DEFAULT_GROUP_BY;
  if (!shown.teammates) return DEFAULT_GROUP_BY;
  return groupBy === "person_workspace" && shown.workspaces < 2 ? DEFAULT_GROUP_BY : groupBy;
}

/**
 * Every #1, then every #2, …, by each row's rank (the server's number for a
 * teammate's, so a lone #5 left after a cap still sits with the #5s; its
 * place in its owner's list where it has none) plus its workspace's handicap
 * (weightedRank), so across workspaces a weighted #1 can fall below another's
 * #2; within one workspace the handicap moves every row alike. Ties by rank,
 * then the order ownerGroups gives (the viewer first, then by owner name).
 */
function interleave(people: readonly OwnerGroup[], handicaps: SectionOptions["handicaps"]): RankedRow[] {
  const ranked = people.flatMap((p, person) => p.active.map((row, i) => {
    const rank = row.rank ?? i + 1;
    return { row, rank, weighted: weightedRank({ rank, handicap: handicaps?.[row.workspace] }), person };
  }));
  ranked.sort((a, b) => a.weighted - b.weighted || a.rank - b.rank || a.person - b.person);
  return ranked.map(({ row, rank }) => ({ row, rank }));
}

/** What narrows and orders the sections (lib/priorityFilters); absent, the page as it is unfiltered, by rank. */
export type SectionView = { filters?: PriorityFilters; sort?: PrioritySort; kindsOf?: KindsOf };

/**
 * The sections a grouping draws. The grouping is chosen over the rows the
 * chips show; the filters then narrow them, so a workspace or person with
 * nothing left has no heading. Completed rows are left to the timeline. A
 * status filter lists every matching row (open by rank, then the rest in
 * ownerGroups' past order) and drops the fold. A sort other than rank
 * orders each group's list by its key; in Workspace grouping it orders the
 * whole section, with no interleave by rank.
 */
export function buildSections(rows: readonly PriorityRow[], opts: SectionOptions & SectionView & { groupBy: unknown }): Sections {
  const { filters = DEFAULT_FILTERS, sort = DEFAULT_SORT, kindsOf = noKinds } = opts;
  const shown = shownRows(rows, opts.hidden);
  const groupBy = effectiveGroupBy(opts.groupBy, { workspaces: new Set(shown.map((r) => r.workspace)).size, teammates: shown.some((r) => !r.mine) });
  const workspaces = byWorkspace(filterRows(rows, filters, opts.hidden, kindsOf).filter((r) => !isCompleted(r) && r.status !== "evaluating"), opts);
  const flat = filters.statuses.length > 0;
  // A group's listed rows and its folds under the filters and sort.
  const ordered = (g: OwnerGroup): OwnerGroup => (flat || sort !== "rank"
    ? { ...g, active: sortRows(flat ? [...g.active, ...g.sleeping, ...g.past] : g.active, sort, kindsOf), sleeping: flat ? [] : g.sleeping, past: flat ? [] : g.past }
    : g);

  if (groupBy === "workspace" || groupBy === "none") {
    const groups = groupBy === "none" ? [{ key: "all", name: "", rows: workspaces.flatMap((w) => w.rows) }] : workspaces;
    return {
      groupBy,
      sections: groups.filter((g) => g.rows.length > 0).map(({ key, name, rows }) => {
        const people = ownerGroups(rows);
        const sleeping = people.flatMap((p) => p.sleeping);
        const past = people.flatMap((p) => p.past);
        const active: RankedRow[] = sort === "rank"
          ? [...interleave(people, opts.handicaps), ...(flat ? [...sleeping, ...past].map((row) => ({ row, rank: row.rank })) : [])]
          : sortRows(people.flatMap((p) => (flat ? [...p.active, ...p.sleeping, ...p.past] : p.active)), sort, kindsOf).map((row) => ({ row, rank: row.rank }));
        return { key, name, active, sleeping: flat ? [] : sleeping, past: flat ? [] : past };
      }),
    };
  }

  const perWorkspace = workspaces.map(({ key, name, rows }) => ({ key, name, people: ownerGroups(rows).map(ordered) }));
  if (groupBy === "workspace_person") return { groupBy, sections: perWorkspace };

  const people = ownerGroups(workspaces.flatMap((w) => w.rows));
  return {
    groupBy,
    sections: people.map(({ user_id, owner, mine }) => ({
      user_id,
      owner,
      mine,
      workspaces: perWorkspace.flatMap(({ key, name, people }) => {
        const g = people.find((p) => p.user_id === user_id);
        return g ? [{ key, name, active: g.active, sleeping: g.sleeping, past: g.past }] : [];
      }),
    })),
  };
}

export type PageControls = {
  /** Every workspace on the page, hidden or not, in section order, with its open priorities' count. */
  workspaces: Array<{ key: string; name: string; count: number }>;
  /** More than one workspace on the page. */
  showChips: boolean;
  /** A teammate's priority is shown. */
  showGroupBy: boolean;
  /** Person then workspace only with more than one workspace shown. */
  groupByOptions: GroupBy[];
  /** More than one workspace shown. */
  showSectionHeadings: boolean;
};

/** `workspaceCounts`: each chip's count when filters narrow the page (lib/priorityFilters facetCounts), else its open priorities. */
export function pageControls(rows: readonly PriorityRow[], opts: SectionOptions & { workspaceCounts?: Readonly<Record<string, number>> }): PageControls {
  const workspaces = byWorkspace(pageRows(rows), opts).map(({ key, name, rows }) => ({ key, name, count: opts.workspaceCounts?.[key] ?? rows.filter(isOpen).length }));
  const shown = shownRows(rows, opts.hidden);
  const visible = new Set(shown.map((r) => r.workspace)).size;
  return {
    workspaces,
    showChips: workspaces.length > 1,
    showGroupBy: shown.some((r) => !r.mine),
    groupByOptions: GROUP_BYS.filter((g) => g !== "person_workspace" || visible > 1),
    showSectionHeadings: visible > 1,
  };
}

/** Faces only tell people apart: shown when a teammate's priority is on the page and the person filter does not pick one person. */
export const showsFaces = (controls: Pick<PageControls, "showGroupBy">, filters: Pick<PriorityFilters, "people">): boolean =>
  controls.showGroupBy && filters.people.length !== 1;

/** The header count: everyone's open priorities in the sections shown. */
export function visibleCount(rows: readonly PriorityRow[], hidden: readonly string[]): number {
  return shownRows(rows, hidden).filter(isOpen).length;
}

/**
 * Drag to rank: the viewer's own open priorities, in every grouping, while
 * the list is in rank order with no status filter (a drop lands only among
 * the dragged one's owner and workspace, PrioritiesView). `groupBy` is the one
 * buildSections used.
 */
export function rankDraggable(_groupBy: GroupBy, row: Pick<PriorityRow, "mine" | "status" | "snoozed_until">, view: { sort?: PrioritySort; filters?: Pick<PriorityFilters, "statuses"> } = {}): boolean {
  return row.mine && row.status === "active" && !isSleeping(row) && (view.sort ?? DEFAULT_SORT) === "rank" && !view.filters?.statuses.length;
}

/** A heading's mark: a workspace's icon, or a person's face (their first row carries it). */
export type HeadingMark = { workspace: string } | { face: Pick<PriorityRow, "owner" | "owner_image" | "mine"> } | null;

/**
 * What the list draws, top to bottom, as one flat keyed list, so a row keeps
 * its identity (web: its mounted block) when Group by moves it under another
 * heading. Heading keys: `ws:<workspace key>`, `person:<user id>`, a group
 * inside a section `<outer>/<inner>` (`ws:team:abc/person:u1`). A row is
 * keyed by its short id, a fold by `<its group's key>/sleeping` or `/past`. `under` names
 * the drawn headings a row or fold sits under, outermost first. `face` puts
 * the owner's face after the rank (Workspace grouping; its folds too).
 */
export type SectionItem =
  | { kind: "heading"; key: string; level: "section" | "group"; mark: HeadingMark; name: string; count?: number }
  | { kind: "row"; key: string; row: PriorityRow; under: string[]; face?: boolean }
  /** A group's folded rows: its Sleeping fold (`<group>/sleeping`, above) or its Stashed fold (`<group>/past`). */
  | { kind: "past"; key: string; under: string[]; rows: PriorityRow[]; fold: "sleeping" | "stashed" };

const wsKey = (workspace: string) => `ws:${workspace}`;
const personKey = (userId: string) => `person:${userId}`;

/**
 * buildSections' layout as items: `headings` (more than one workspace shown,
 * pageControls showSectionHeadings) gives each workspace its heading,
 * `people` (more than one person on the page) labels each person inside one,
 * and in Workspace or None grouping puts each row's owner face after its rank.
 * Person then workspace always draws both.
 */
export function sectionItems(sections: Sections, { headings, people }: { headings: boolean; people: boolean }): SectionItem[] {
  const out: SectionItem[] = [];
  const heading = (key: string, level: "section" | "group", mark: HeadingMark, name: string, count?: number) =>
    out.push({ kind: "heading", key, level, mark, name, ...(count != null ? { count } : {}) });
  const group = (key: string, under: string[], active: readonly PriorityRow[], sleeping: PriorityRow[], past: PriorityRow[], face?: boolean) => {
    for (const row of active) out.push({ kind: "row", key: row.short_id, row, under, ...(face ? { face } : {}) });
    if (sleeping.length) out.push({ kind: "past", key: `${key}/sleeping`, under, rows: sleeping, fold: "sleeping" });
    if (past.length) out.push({ kind: "past", key: `${key}/past`, under, rows: past, fold: "stashed" });
  };
  const faceOf = (rows: readonly PriorityRow[]): HeadingMark => (rows[0] ? { face: rows[0] } : null);
  if (sections.groupBy === "none") {
    for (const s of sections.sections) group("all", [], s.active.map((x) => x.row), s.sleeping, s.past, people);
  } else if (sections.groupBy === "workspace") {
    for (const s of sections.sections) {
      const key = wsKey(s.key);
      if (headings) heading(key, "section", { workspace: s.key }, s.name, s.active.length);
      group(key, headings ? [key] : [], s.active.map((x) => x.row), s.sleeping, s.past, people);
    }
  } else if (sections.groupBy === "person_workspace") {
    for (const p of sections.sections) {
      const key = personKey(p.user_id);
      heading(key, "section", faceOf(p.workspaces.flatMap((w) => [...w.active, ...w.sleeping, ...w.past])), p.mine ? "You" : p.owner, p.workspaces.reduce((n, w) => n + w.active.length, 0));
      for (const w of p.workspaces) {
        const inner = `${key}/${wsKey(w.key)}`;
        heading(inner, "group", { workspace: w.key }, w.name);
        group(inner, [key, inner], w.active, w.sleeping, w.past);
      }
    }
  } else {
    for (const s of sections.sections) {
      const key = wsKey(s.key);
      if (headings) heading(key, "section", { workspace: s.key }, s.name, s.people.reduce((n, p) => n + p.active.length, 0));
      for (const p of s.people) {
        const inner = `${key}/${personKey(p.user_id)}`;
        if (people) heading(inner, "group", faceOf([...p.active, ...p.sleeping, ...p.past]), p.mine ? "You" : p.owner);
        group(inner, [...(headings ? [key] : []), ...(people ? [inner] : [])], p.active, p.sleeping, p.past);
      }
    }
  }
  return out;
}

/** Every priority the items draw, open or folded: their models share one scale. */
export const itemRows = (items: readonly SectionItem[]): PriorityRow[] =>
  items.flatMap((i) => (i.kind === "row" ? [i.row] : i.kind === "past" ? i.rows : []));
