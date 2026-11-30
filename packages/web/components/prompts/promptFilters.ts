// The Prompts page's controls as data: which prompts show (people, projects,
// tapped decision answers, the search text), how columns and prompts are
// ordered, and which facts each run of prompts names (the Show chips). The
// filters ride the address and are remembered per viewer (lib/rememberedFilters);
// the search text is the page's own.
import type { PromptRow } from "../../hooks/useSyncPrompts";

type Params = { get(name: string): string | null };

export const SHOW_KINDS = ["session", "priority", "task", "pr", "project", "branch"] as const;
export type ShowKind = (typeof SHOW_KINDS)[number];
export const SHOW_LABEL: Record<ShowKind, string> = { session: "Session", priority: "Priority", task: "Task", pr: "PR", project: "Project", branch: "Branch" };
const DEFAULT_SHOW: readonly ShowKind[] = ["session", "priority"];

export const COLUMN_SORTS = ["prompts", "words", "name", "first"] as const;
export type ColumnSort = (typeof COLUMN_SORTS)[number];
export const COLUMN_SORT_LABEL: Record<ColumnSort, string> = { prompts: "Most prompts", words: "Most words", name: "Name", first: "First to start" };

export type PromptFilters = {
  /** User ids; empty shows everyone. */
  people: string[];
  /** Folder names; empty shows every project. */
  projects: string[];
  /** Leave out decision answers that only picked an option. */
  hideTaps: boolean;
  cols: ColumnSort;
  newestFirst: boolean;
  show: ShowKind[];
};

/** The address keys the page's filters use: the ones a bare address is filled from. */
export const FILTER_KEYS = ["people", "project", "taps", "cols", "order", "show"] as const;

const list = (v: string | null) => (v ? v.split(",").filter(Boolean) : []);
const isShow = (k: string): k is ShowKind => (SHOW_KINDS as readonly string[]).includes(k);

export function readFilters(p: Params): PromptFilters {
  const show = p.get("show");
  const cols = p.get("cols");
  return {
    people: list(p.get("people")),
    projects: list(p.get("project")),
    hideTaps: p.get("taps") === "hide",
    cols: (COLUMN_SORTS as readonly string[]).includes(cols ?? "") ? (cols as ColumnSort) : "prompts",
    newestFirst: p.get("order") === "new",
    show: show === null ? [...DEFAULT_SHOW] : show === "none" ? [] : list(show).filter(isShow),
  };
}

/** The filters in address encoding; a default is null (left out). */
export function filterParams(f: PromptFilters): Record<(typeof FILTER_KEYS)[number], string | null> {
  const show = SHOW_KINDS.filter((k) => f.show.includes(k));
  const defaultShow = show.length === DEFAULT_SHOW.length && DEFAULT_SHOW.every((k) => show.includes(k));
  return {
    people: f.people.length ? f.people.join(",") : null,
    project: f.projects.length ? f.projects.join(",") : null,
    taps: f.hideTaps ? "hide" : null,
    cols: f.cols === "prompts" ? null : f.cols,
    order: f.newestFirst ? "new" : null,
    show: defaultShow ? null : show.length ? show.join(",") : "none",
  };
}

/** Whether anything leaves prompts out (the search text included). */
export const isNarrowed = (f: PromptFilters, q: string) => f.people.length > 0 || f.projects.length > 0 || f.hideTaps || q.trim() !== "";

type Facet = "people" | "projects";

function keeps(r: PromptRow, f: PromptFilters, q: string, except?: Facet): boolean {
  if (except !== "people" && f.people.length && !f.people.includes(String(r.user_id))) return false;
  if (except !== "projects" && f.projects.length && !(r.project && f.projects.includes(r.project))) return false;
  if (f.hideTaps && r.decision?.picked) return false;
  if (q && !r.text.toLowerCase().includes(q) && !r.session_title.toLowerCase().includes(q)) return false;
  return true;
}

/** The prompts the filters keep. */
export function filterRows(rows: readonly PromptRow[], f: PromptFilters, search: string): PromptRow[] {
  const q = search.trim().toLowerCase();
  return rows.filter((r) => keeps(r, f, q));
}

/** Each person's and each project's count among the prompts every other filter keeps, so a pick shows what it would list. */
export function facetCounts(rows: readonly PromptRow[], f: PromptFilters, search: string): { people: Map<string, number>; projects: Map<string, number> } {
  const q = search.trim().toLowerCase();
  const people = new Map<string, number>();
  const projects = new Map<string, number>();
  for (const r of rows) {
    if (keeps(r, f, q, "people")) people.set(String(r.user_id), (people.get(String(r.user_id)) ?? 0) + 1);
    if (r.project && keeps(r, f, q, "projects")) projects.set(r.project, (projects.get(r.project) ?? 0) + 1);
  }
  return { people, projects };
}

/** Every person and project in the day, so an option stays listed while another filter hides all its prompts. */
export function dayFacets(rows: readonly PromptRow[]): { people: string[]; projects: string[] } {
  const people = new Set<string>();
  const projects = new Set<string>();
  for (const r of rows) {
    people.add(String(r.user_id));
    if (r.project) projects.add(r.project);
  }
  return { people: [...people], projects: [...projects].sort((a, b) => a.localeCompare(b)) };
}

/** Prompts in a row to one session: they share one header, which names the session and its facts. */
export type PromptRun = { key: string; conversation_id: string; rows: PromptRow[] };

export function runsOf(rows: readonly PromptRow[]): PromptRun[] {
  const runs: PromptRun[] = [];
  for (const r of rows) {
    const last = runs[runs.length - 1];
    if (last && last.conversation_id === String(r.conversation_id)) last.rows.push(r);
    else runs.push({ key: r._id, conversation_id: String(r.conversation_id), rows: [r] });
  }
  return runs;
}

export type PromptColumn<P> = { userId: string; person: P | undefined; rows: PromptRow[]; words: number };

/** One column per person, their prompts in the chosen order; the viewer's first, then the rest by the chosen sort. */
export function columnsOf<P>(
  rows: readonly PromptRow[],
  personOf: (userId: string) => P | undefined,
  nameOf: (person: P | undefined) => string,
  viewerId: string | undefined,
  f: Pick<PromptFilters, "cols" | "newestFirst">,
): PromptColumn<P>[] {
  const byUser = new Map<string, PromptColumn<P>>();
  for (const r of rows) {
    const id = String(r.user_id);
    let col = byUser.get(id);
    if (!col) byUser.set(id, (col = { userId: id, person: personOf(id), rows: [], words: 0 }));
    col.rows.push(r);
    col.words += r.words;
  }
  const cols = [...byUser.values()];
  for (const c of cols) c.rows.sort((a, b) => (f.newestFirst ? b.timestamp - a.timestamp : a.timestamp - b.timestamp));
  const first = (c: PromptColumn<P>) => Math.min(...c.rows.map((r) => r.timestamp));
  const by: Record<ColumnSort, (a: PromptColumn<P>, b: PromptColumn<P>) => number> = {
    prompts: (a, b) => b.rows.length - a.rows.length,
    words: (a, b) => b.words - a.words,
    name: (a, b) => nameOf(a.person).localeCompare(nameOf(b.person)),
    first: (a, b) => first(a) - first(b),
  };
  return cols.sort((a, b) => Number(b.userId === viewerId) - Number(a.userId === viewerId) || by[f.cols](a, b));
}
