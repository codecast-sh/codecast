// /priorities' filters and sorts as pure functions, for both apps (the
// phone's Metro bundle reads this file: relative imports only). A filter is
// AND across facets and OR within one: person, workspace (the page's chips,
// kept as the negative `hidden` list so a new workspace starts on), status,
// item state, an open critical task, a plan, and search text over titles. Each option's count is faceted: the rows it would list given every
// other facet. The address encodes them (parseFilterParams / filterParams);
// lib/prioritySections lays the filtered rows out and sorts them, and
// lib/priorityTimeline draws the completed ones (isCompleted) below them.
import type { PriorityItemState } from "@codecast/shared/contracts/priorities";
import type { PriorityRow } from "./priorities";
import type { PriorityModel } from "./priorityList";
import type { GroupBy } from "./prioritySections";

export type PrioritySort = "rank" | "recent" | "needs_you" | "critical" | "newest";
export const SORTS: readonly PrioritySort[] = ["rank", "recent", "needs_you", "critical", "newest"];
export const DEFAULT_SORT: PrioritySort = "rank";
export const SORT_LABEL: Record<PrioritySort, string> = { rank: "Rank", recent: "Recent activity", needs_you: "Needs you first", critical: "Most open critical", newest: "Newest" };
// The menus spell a choice out (SORT_LABEL, lib/prioritySections GROUP_BY_LABEL); the toolbar's faces keep a short name, as the rail's do.
export const SORT_SHORT: Record<PrioritySort, string> = { rank: "Rank", recent: "Recent", needs_you: "Needs you", critical: "Critical", newest: "Newest" };
export const GROUP_SHORT: Record<GroupBy, string> = { workspace_person: "Workspace, person", person_workspace: "Person, workspace", workspace: "Workspace", none: "None" };

/** The states an open item can show that the Filter offers (a new state is a compile error here, never an item no filter finds); a delivered session waits on a read, not on work, so it is no facet. */
export type ItemFacet = Exclude<PriorityItemState, "done" | "delivered">;
export const ITEM_FACETS: readonly ItemFacet[] = ["needs_you", "working", "idle", "unstarted"];
export const ITEM_LABEL: Record<ItemFacet, string> = { needs_you: "Needs you", working: "Working", idle: "Idle", unstarted: "Not started" };

/** Active is open (its critical path not finished); Completed is done (isCompleted). */
export type StatusFacet = "active" | "completed" | "set_aside" | "quiet";
export const STATUS_FACETS: readonly StatusFacet[] = ["active", "completed", "set_aside", "quiet"];
export const STATUS_LABEL: Record<StatusFacet, string> = { active: "Active", completed: "Completed", set_aside: "Stashed", quiet: "Idle" };

export type PriorityFilters = {
  /** User ids; [] = everyone. */
  people: string[];
  /** [] = the whole page: open ones listed, sleeping, stashed and quiet folded, completed ones in the timeline below. */
  statuses: StatusFacet[];
  /** Has an open item in one of these states. */
  items: ItemFacet[];
  /** Has an open critical task. */
  critical: boolean;
  /** Has a plan among its items. */
  plan: boolean;
  /** Search text, never remembered. */
  q: string;
};

export const DEFAULT_FILTERS: PriorityFilters = Object.freeze({ people: [], statuses: [], items: [], critical: false, plan: false, q: "" }) as PriorityFilters;

/**
 * A row's open items counted by state, from the live models (the inbox's
 * verdict laid over the server's). The caller builds it; this module never
 * builds models.
 */
export type KindsOf = (row: PriorityRow) => ReadonlyMap<PriorityItemState, number>;
const NO_KINDS: ReadonlyMap<PriorityItemState, number> = new Map();
export const noKinds: KindsOf = () => NO_KINDS;

/** Any facet narrows the rows (the workspace chips aside). */
export const hasFilters = (f: PriorityFilters): boolean =>
  f.people.length > 0 || f.statuses.length > 0 || f.items.length > 0 || f.critical || f.plan || f.q.trim() !== "";

/** Open critical tasks, off the row's counts (read live from the store's task rows, lib/priorityLive, so a task closed here moves them at once). */
export const openCritical = (row: Pick<PriorityRow, "counts">): number => Math.max(0, row.counts.critical_total - row.counts.critical_done);

type CompletionRow = Pick<PriorityRow, "status" | "snoozed_until">;

/**
 * Finished: done. The row's status is read live (lib/priorityLive lays the
 * store's task rows over it and takes the status its critical path gives), so
 * closing the last critical task moves the priority into the timeline, and
 * reopening one back into its ranked list, on the same paint.
 */
export const isCompleted = (row: CompletionRow): boolean => row.status === "done";

/**
 * Snoozed until a time still ahead: an active priority that keeps its place
 * but holds no rank and draws in its group's Sleeping fold until then. Read
 * against the clock when called; a list that must wake on time re-reads on
 * the clock (hooks/usePriorities).
 */
export function isSleeping(row: Pick<PriorityRow, "status" | "snoozed_until">, now: number = Date.now()): boolean {
  return row.status === "active" && row.snoozed_until != null && row.snoozed_until > now;
}

/** Active, not sleeping and not completed: what holds a rank and lists in the sections. One argument, so `rows.filter(isOpen)` reads the clock, never an index. */
export const isOpen = (row: CompletionRow): boolean => row.status === "active" && !isSleeping(row) && !isCompleted(row);

/** The status option a row answers to; merged rows to none. */
export function statusOf(row: CompletionRow): StatusFacet | null {
  if (row.status === "merged") return null;
  if (isCompleted(row)) return "completed";
  // Evaluating is still open work: the Active filter keeps it.
  if (row.status === "evaluating") return "active";
  return row.status === "done" ? "completed" : row.status;
}

const haystacks = new WeakMap<PriorityRow, string>();
/** The row's title and its items' titles, lowercased, one per line: a term never matches across two. */
function haystackOf(row: PriorityRow): string {
  let h = haystacks.get(row);
  if (h === undefined) {
    h = [row.title, ...(row.items ?? []).map((i) => i.title)].join("\n").toLowerCase();
    haystacks.set(row, h);
  }
  return h;
}

const termsOf = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

/** The rows a page draws: merged ones never. */
export const pageRows = (rows: readonly PriorityRow[]) => rows.filter((r) => r.status !== "merged");

/** The workspaces turned off, except that a page holding one workspace never hides it into an empty page. */
export function effectiveHidden(rows: readonly PriorityRow[], hidden: readonly string[]): readonly string[] {
  return new Set(pageRows(rows).map((r) => r.workspace)).size > 1 ? hidden : NO_HIDDEN;
}
/** One empty list, so a memo that takes effectiveHidden holds on a one-workspace page. */
const NO_HIDDEN: readonly string[] = [];

type Facet = "person" | "workspace" | "status" | "item" | "critical" | "plan" | "q";

/** It carries a plan: a plan item, or a session standing for one. */
const hasPlan = (r: PriorityRow) => (r.items ?? []).some((i) => i.kind === "plan" || (i.kind === "session" && !!i.plan));
type Test = (row: PriorityRow) => boolean;

/** One predicate per facet that narrows, so a count can leave its own facet out. Status here is "listed": open unless a status filter names others. */
function facetTests(rows: readonly PriorityRow[], f: PriorityFilters, hidden: readonly string[], kindsOf: KindsOf): Array<[Facet, Test]> {
  const tests: Array<[Facet, Test]> = [];
  const off = effectiveHidden(rows, hidden);
  if (off.length) tests.push(["workspace", (r) => !off.includes(r.workspace)]);
  if (f.people.length) tests.push(["person", (r) => f.people.includes(String(r.user_id))]);
  tests.push(["status", f.statuses.length ? (r) => { const s = statusOf(r); return s != null && f.statuses.includes(s); } : isOpen]);
  if (f.items.length) tests.push(["item", (r) => { const k = kindsOf(r); return f.items.some((m) => (k.get(m) ?? 0) > 0); }]);
  if (f.critical) tests.push(["critical", (r) => openCritical(r) > 0]);
  if (f.plan) tests.push(["plan", hasPlan]);
  const terms = termsOf(f.q);
  if (terms.length) tests.push(["q", (r) => { const h = haystackOf(r); return terms.every((t) => h.includes(t)); }]);
  return tests;
}

/**
 * The rows the page draws for these filters: every facet but status, which
 * with no status filter keeps every status (the open ones listed, set aside
 * and quiet folded, lib/prioritySections; completed ones in the timeline,
 * lib/priorityTimeline); with one, only the statuses it names.
 */
export function filterRows(rows: readonly PriorityRow[], f: PriorityFilters, hidden: readonly string[], kindsOf: KindsOf = noKinds): PriorityRow[] {
  const tests = facetTests(rows, f, hidden, kindsOf).filter(([k]) => k !== "status" || f.statuses.length > 0).map(([, t]) => t);
  return pageRows(rows).filter((r) => tests.every((t) => t(r)));
}

/**
 * The rows the Completed timeline draws: completed ones passing every facet
 * but status, shown with no status filter or one that names Completed.
 */
export function completedRows(rows: readonly PriorityRow[], f: PriorityFilters, hidden: readonly string[], kindsOf: KindsOf = noKinds): PriorityRow[] {
  if (f.statuses.length && !f.statuses.includes("completed")) return [];
  const tests = facetTests(rows, f, hidden, kindsOf).filter(([k]) => k !== "status").map(([, t]) => t);
  return pageRows(rows).filter((r) => isCompleted(r) && tests.every((t) => t(r)));
}

/**
 * The rows the Evaluating section draws: evaluating ones passing every facet
 * but status, shown with no status filter or one that names Active (statusOf),
 * the soonest check first, those with none set last.
 */
export function evaluatingRows(rows: readonly PriorityRow[], f: PriorityFilters, hidden: readonly string[], kindsOf: KindsOf = noKinds): PriorityRow[] {
  if (f.statuses.length && !f.statuses.includes("active")) return [];
  const tests = facetTests(rows, f, hidden, kindsOf).filter(([k]) => k !== "status").map(([, t]) => t);
  return pageRows(rows)
    .filter((r) => r.status === "evaluating" && tests.every((t) => t(r)))
    .sort((a, b) => (a.check_at ?? Infinity) - (b.check_at ?? Infinity) || a.title.localeCompare(b.title));
}

export type FacetCounts = {
  /** By user id. */
  people: Record<string, number>;
  /** By workspace key. */
  workspaces: Record<string, number>;
  statuses: Record<StatusFacet, number>;
  items: Record<ItemFacet, number>;
  critical: number;
  plan: number;
  /** The rows listed now: open ones, or with a status filter the statuses it names (the header's n). */
  listed: number;
  /** The rows of the listed statuses with nothing else narrowing them (the header's m). */
  total: number;
};

const countBy = <K extends string>(keys: readonly K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/**
 * For every option of every facet, how many rows would be listed if it were
 * picked, given every other facet. Status options count rows of that status
 * given the other facets. One pass per facet; call it once per change.
 */
export function facetCounts(rows: readonly PriorityRow[], f: PriorityFilters, hidden: readonly string[], kindsOf: KindsOf = noKinds): FacetCounts {
  const all = pageRows(rows);
  const tests = facetTests(rows, f, hidden, kindsOf);
  const passing = (except: Facet) => {
    const ts = tests.filter(([k]) => k !== except).map(([, t]) => t);
    return all.filter((r) => ts.every((t) => t(r)));
  };
  const listedStatus = tests.find(([k]) => k === "status")![1];
  const out: FacetCounts = { people: {}, workspaces: {}, statuses: countBy(STATUS_FACETS), items: countBy(ITEM_FACETS), critical: 0, plan: 0, listed: 0, total: 0 };
  for (const r of passing("person")) out.people[String(r.user_id)] = (out.people[String(r.user_id)] ?? 0) + 1;
  for (const r of all) out.workspaces[r.workspace] ??= 0;
  for (const r of passing("workspace")) out.workspaces[r.workspace]++;
  for (const r of passing("status")) { const s = statusOf(r); if (s) out.statuses[s]++; }
  for (const r of passing("item")) { const k = kindsOf(r); for (const m of ITEM_FACETS) if ((k.get(m) ?? 0) > 0) out.items[m]++; }
  for (const r of passing("critical")) if (openCritical(r) > 0) out.critical++;
  for (const r of passing("plan")) if (hasPlan(r)) out.plan++;
  out.listed = all.filter((r) => tests.every(([, t]) => t(r))).length;
  out.total = all.filter(listedStatus).length;
  return out;
}

const NO_OPEN_KINDS: ReadonlyMap<PriorityItemState, number> = new Map();

/** A priority's open items counted by live state: what a KindsOf hands back. */
export function openKinds(m: Pick<PriorityModel, "open" | "low">): ReadonlyMap<PriorityItemState, number> {
  const out = new Map<PriorityItemState, number>();
  for (const x of [...m.open, ...m.low]) out.set(x.state, (out.get(x.state) ?? 0) + 1);
  return out.size ? out : NO_OPEN_KINDS;
}

/** Each row's open items by live state, read off the models built for the page (a row without one has none). */
export function kindsOfModels(models: readonly Pick<PriorityModel, "row" | "open" | "low">[]): KindsOf {
  const byId = new Map(models.map((m) => [m.row.short_id, openKinds(m)]));
  return (r) => byId.get(r.short_id) ?? NO_OPEN_KINDS;
}

/** Someone with a priority on the page, as the Filter menu lists them. */
export type FilterPerson = { user_id: string; name: string; image: string | null; mine: boolean };

/** Everyone with a priority on the page, once each: the viewer first (as "You"), then by name. */
export function peopleOf(rows: readonly PriorityRow[]): FilterPerson[] {
  const byId = new Map<string, FilterPerson>();
  for (const r of pageRows(rows)) {
    const id = String(r.user_id);
    if (!byId.has(id)) byId.set(id, { user_id: id, name: r.mine ? "You" : r.owner, image: r.owner_image ?? null, mine: r.mine });
  }
  return [...byId.values()].sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name) || a.user_id.localeCompare(b.user_id));
}

/**
 * What the filters hide: the rows of the listed statuses (open ones, or a
 * status filter's) that some other facet or a hidden workspace keeps off the
 * page, and how many of them have an open item that needs the viewer.
 */
export function hiddenByFilters(rows: readonly PriorityRow[], f: PriorityFilters, hidden: readonly string[], kindsOf: KindsOf = noKinds): { count: number; needsYou: number } {
  const tests = facetTests(rows, f, hidden, kindsOf);
  const listedStatus = tests.find(([k]) => k === "status")![1];
  let count = 0;
  let needsYou = 0;
  for (const r of pageRows(rows)) {
    if (!listedStatus(r) || tests.every(([, t]) => t(r))) continue;
    count++;
    if ((kindsOf(r).get("needs_you") ?? 0) > 0) needsYou++;
  }
  return { count, needsYou };
}

/** A filter that is on, as a removable pill: its label, and the change that takes it off. */
export type FilterPill = { key: string; label: string; remove: Partial<PriorityFilters> };

/** Every filter that is on, as pills, in the Filter menu's order (search text and workspaces aside). */
export function filterPills(f: PriorityFilters, people: readonly FilterPerson[]): FilterPill[] {
  const out: FilterPill[] = [];
  for (const uid of f.people) out.push({ key: `person:${uid}`, label: people.find((p) => p.user_id === uid)?.name ?? uid, remove: { people: f.people.filter((x) => x !== uid) } });
  for (const s of f.statuses) out.push({ key: `status:${s}`, label: STATUS_LABEL[s], remove: { statuses: f.statuses.filter((x) => x !== s) } });
  for (const m of f.items) out.push({ key: `item:${m}`, label: ITEM_LABEL[m], remove: { items: f.items.filter((x) => x !== m) } });
  if (f.critical) out.push({ key: "critical", label: "Open critical", remove: { critical: false } });
  if (f.plan) out.push({ key: "plan", label: "Has a plan", remove: { plan: false } });
  return out;
}

/**
 * What the toolbar's Filter face names, as the rail names its terms: the
 * search text in curly quotes, each filter, then the workspaces
 * (workspaceTerms), never the default viewer alone (ownOnly). Its × clears
 * every one of them. Web's and the phone's toolbars both read it.
 */
export function filterTerms({ q, filters, people, off, workspaces, own }: {
  q: string;
  filters: PriorityFilters;
  people: readonly FilterPerson[];
  /** Whom filters never chosen show (ownByDefault). */
  own?: string;
  /** The workspaces the page hides (effectiveHidden). */
  off: readonly string[];
  /** Every workspace on the page, by name. */
  workspaces: readonly { key: string; name: string }[];
}): string[] {
  return [
    ...(q.trim() ? [`‘${q.trim()}’`] : []),
    ...filterPills(ownOnly(filters, own) ? { ...filters, people: [] } : filters, people).map((p) => p.label),
    ...workspaceTerms(workspaces, off),
  ];
}

/**
 * The workspaces a narrowed page holds, by the shorter side: the ones shown
 * while they are no more than the hidden ones ("Personal"), else "Not <name>"
 * for each hidden one; "No workspace" when every one is hidden. Nothing
 * while none is hidden or the page holds one.
 */
function workspaceTerms(workspaces: readonly { key: string; name: string }[], off: readonly string[]): string[] {
  const hidden = workspaces.filter((w) => off.includes(w.key));
  if (workspaces.length < 2 || hidden.length === 0) return [];
  const shown = workspaces.filter((w) => !off.includes(w.key));
  if (shown.length === 0) return ["No workspace"];
  return shown.length <= hidden.length ? shown.map((w) => w.name) : hidden.map((w) => `Not ${w.name}`);
}

// ── Sorts ────────────────────────────────────────────────────────────────

const byRankThenTitle = (a: PriorityRow, b: PriorityRow) =>
  (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.title.localeCompare(b.title);

/** The sort's comparator; ties by rank, then title. Rank itself is the caller's order (null: leave the list as it is). */
export function sortComparator(sort: PrioritySort, kindsOf: KindsOf = noKinds): ((a: PriorityRow, b: PriorityRow) => number) | null {
  const key = (fn: (r: PriorityRow) => number) => (a: PriorityRow, b: PriorityRow) => fn(b) - fn(a) || byRankThenTitle(a, b);
  switch (sort) {
    case "rank": return null;
    case "recent": return key((r) => r.last_active_at);
    case "newest": return key((r) => r.first_seen_at);
    case "critical": return key(openCritical);
    case "needs_you": return key((r) => kindsOf(r).get("needs_you") ?? 0);
  }
}

/** `list` in the sort's order (a copy), or `list` itself under rank. */
export function sortRows<T extends PriorityRow>(list: T[], sort: PrioritySort, kindsOf: KindsOf = noKinds): T[] {
  const cmp = sortComparator(sort, kindsOf);
  return cmp ? [...list].sort(cmp) : list;
}

// ── Address ──────────────────────────────────────────────────────────────

/** Every param the filters own; an address naming none of them opens the remembered view. */
export const FILTER_PARAMS = ["person", "hide", "status", "item", "critical", "plan", "q", "sort"] as const;

export type FilterState = { filters: PriorityFilters; sort: PrioritySort; hidden: string[] };

type Params = { get(name: string): string | null };
const list = (v: string | null) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
const known = <T extends string>(values: string[], allowed: readonly T[]): T[] => allowed.filter((a) => values.includes(a));
/** Status values as an address or pref holds them: `done`, from before Completed folded it in, reads as `completed`. */
const knownStatuses = (values: string[]) => known(values.map((v) => (v === "done" ? "completed" : v)), STATUS_FACETS);

/** Whether the address names any filter param. */
export const namesFilters = (search: Params) => FILTER_PARAMS.some((k) => search.get(k) != null);

/**
 * The view an address names. `hide` lists the workspaces turned off, the same
 * negative list as the pref, so a workspace that appears later starts shown.
 * Unknown values are dropped; an absent param is its default.
 */
export function parseFilterParams(search: Params): FilterState {
  const sort = SORTS.find((s) => s === search.get("sort")) ?? DEFAULT_SORT;
  return {
    filters: {
      people: [...new Set(list(search.get("person")))],
      statuses: knownStatuses(list(search.get("status"))),
      items: known(list(search.get("item")), ITEM_FACETS),
      critical: search.get("critical") === "1",
      plan: search.get("plan") === "1",
      q: search.get("q") ?? "",
    },
    sort,
    hidden: [...new Set(list(search.get("hide")))],
  };
}

/** The address's params for a view, defaults left out. */
export function filterParams(f: PriorityFilters, sort: PrioritySort, hidden: readonly string[]): URLSearchParams {
  const out = new URLSearchParams();
  if (f.people.length) out.set("person", f.people.join(","));
  if (hidden.length) out.set("hide", hidden.join(","));
  if (f.statuses.length) out.set("status", f.statuses.join(","));
  if (f.items.length) out.set("item", f.items.join(","));
  if (f.critical) out.set("critical", "1");
  if (f.plan) out.set("plan", "1");
  if (f.q.trim()) out.set("q", f.q);
  if (sort !== DEFAULT_SORT) out.set("sort", sort);
  return out;
}

/** Whom filters never chosen show: the viewer when they have an active priority on the page, else everyone (undefined). */
export const ownByDefault = (rows: readonly Pick<PriorityRow, "user_id" | "status">[], viewer: string | undefined): string | undefined =>
  viewer && rows.some((r) => String(r.user_id) === viewer && r.status === "active") ? viewer : undefined;

/** The person filter is that default, the viewer alone: the Filter face does not name it, and its × keeps it. */
export const ownOnly = (f: PriorityFilters, own: string | undefined): boolean => !!own && f.people.length === 1 && f.people[0] === own;

/**
 * The remembered filters (ui pref priorities_view.filters) read with defaults:
 * unknown values dropped, never a q. Filters never chosen show `own`
 * (ownByDefault); once the viewer chooses, the pref says, everyone included.
 */
export function storedFilters(stored: unknown, own?: string): PriorityFilters {
  const chosen = !!stored && typeof stored === "object";
  const s = (chosen ? stored : {}) as Record<string, unknown>;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    people: chosen || !own ? strings(s.people) : [own],
    statuses: knownStatuses(strings(s.statuses)),
    items: known(strings(s.items), ITEM_FACETS),
    critical: s.critical === true,
    plan: s.plan === true,
    q: "",
  };
}

/** A stored sort read with its default. */
export const storedSort = (v: unknown): PrioritySort => SORTS.find((s) => s === v) ?? DEFAULT_SORT;

/** The filters as the pref keeps them: q is never remembered. */
export const rememberedFilters = ({ q: _q, ...rest }: PriorityFilters) => rest;
