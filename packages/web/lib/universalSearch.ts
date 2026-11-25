// Search across the objects the local store already holds, the instant tier
// of every search surface (web's Cmd-K palette, the phone's search). Server
// search lands on top of it (hooks/useRemoteSearch).

import { collapseSameTitle, matchScore } from "./mentionRanking";
import { inActiveWorkspace } from "./workspaceScope";
import { isActiveTask, isOnHumanBoard } from "@codecast/shared/tasks";

// One matcher for tasks/docs/plans over the globally-synced mention index.
// Reuses matchScore() (exact > prefix > substring, every typed word required
// in any order) with a short_id fallback, and
// mirrors the Tasks/Docs pages' team scoping: in a team view keep this team's
// items plus teamless orphans; in the personal view keep only teamless items.
export type MentionRecord = {
  _id: string;
  title: string;
  short_id?: string;
  goal?: string;
  doc_type?: string;
  source_file?: string | null;
  status?: string;
  updated_at?: number;
  team_id?: string | null;
};
// The records a scope can show (its workspace, less the caller's exclusions),
// listed once per records object rather than filtered again on every key,
// with the last query's hits for narrowing.
type Scoped = { rows: MentionRecord[]; last?: { q: string; hits: MentionRecord[] } };
const _scoped = new WeakMap<object, Map<unknown, Map<string, Scoped>>>();
function scopedRecords(records: Record<string, MentionRecord>, teamId: string | undefined, exclude?: (r: MentionRecord) => boolean): Scoped {
  let byExclude = _scoped.get(records);
  if (!byExclude) _scoped.set(records, (byExclude = new Map()));
  let byTeam = byExclude.get(exclude);
  if (!byTeam) byExclude.set(exclude, (byTeam = new Map()));
  let scope = byTeam.get(teamId ?? "");
  if (!scope) {
    const rows: MentionRecord[] = [];
    for (const rec of Object.values(records)) if (!exclude?.(rec) && inActiveWorkspace(rec, teamId)) rows.push(rec);
    byTeam.set(teamId ?? "", (scope = { rows }));
  }
  return scope;
}

export function matchEntities(
  records: Record<string, MentionRecord>,
  query: string,
  teamId: string | undefined,
  cap: number,
  exclude?: (r: MentionRecord) => boolean,
  // With no query, list the most recent records instead of nothing (pick mode
  // browses; the root palette stays session-focused when empty).
  browseWhenEmpty = false,
): MentionRecord[] {
  const q = query.trim().toLowerCase();
  if (!q && !browseWhenEmpty) return [];
  const scope = scopedRecords(records, teamId, exclude);
  // Every hit for "plan r" is a hit for "plan": a query that extends the last
  // one searches only the last one's hits.
  const rows = q && scope.last && q.startsWith(scope.last.q) ? scope.last.hits : scope.rows;
  const hits: MentionRecord[] = [];
  const ranked: Array<{ rec: MentionRecord; rank: number }> = [];
  for (const rec of rows) {
    if (!q) { ranked.push({ rec, rank: 0 }); continue; }
    const titleRank = matchScore(rec.title || "", q);
    const goalRank = rec.goal ? matchScore(rec.goal, q) : Infinity;
    // File-synced docs are titled from their content heading, not their filename;
    // score the source file too so a doc is findable by name/path. Score the
    // basename (strong prefix match) and the full path (matches "dir/file.md").
    let fileRank = Infinity;
    if (rec.source_file) {
      const path = rec.source_file.toLowerCase();
      const base = path.split("/").pop() || path;
      fileRank = Math.min(matchScore(base, q), matchScore(path, q));
    }
    let rank = Math.min(titleRank, goalRank, fileRank);
    if (rank === Infinity) {
      if (!rec.short_id?.toLowerCase().includes(q)) continue;
      rank = 50; // short_id-only hit ranks below any title/goal hit
    }
    hits.push(rec);
    ranked.push({ rec, rank });
  }
  if (q) scope.last = { q, hits };
  ranked.sort((a, b) => a.rank - b.rank || (b.rec.updated_at || 0) - (a.rec.updated_at || 0));
  // Collapse same-title records to one row. Workflow-generated tasks/plans often
  // share an identical title across many distinct ids/statuses (e.g. a "Verify
  // task list covers entire plan" task minted every run), which floods the
  // palette with apparent dupes. Sorted best-first, so the first occurrence per
  // title is the highest-ranked, most-recent representative.
  return collapseSameTitle(ranked.map((r) => r.rec), (rec) => rec.title, cap);
}

/** The mention index's rows with the store's own collections laid over
 *  them, by id. The index is a cross-team sample capped per team, so a
 *  person's own to-dos and notes can be missing from it; the store's
 *  collections hold them for the open workspace (local-first). Rows without a
 *  title are left out. */
export function mergeEntityRows<T extends { _id?: unknown; title?: unknown }>(indexRows: Record<string, T> | undefined, storeRows: Record<string, T> | undefined): T[] {
  const rows = new Map<string, T>();
  for (const row of Object.values(indexRows ?? {})) if (row?._id) rows.set(String(row._id), row);
  for (const row of Object.values(storeRows ?? {})) if (row?._id && row.title) rows.set(String(row._id), row);
  return [...rows.values()];
}

/** A search index over both homes (mergeEntityRows), keyed by id, in the
 *  shape matchMentionGroups reads. */
export function searchIndexOf(s: {
  mentionIndex?: { tasks: Record<string, any>; docs: Record<string, any>; plans: Record<string, any> } | null;
  tasks?: Record<string, any>; docs?: Record<string, any>; plans?: Record<string, any>;
}): { tasks: Record<string, MentionRecord>; docs: Record<string, MentionRecord>; plans: Record<string, MentionRecord> } {
  const idx = s.mentionIndex ?? { tasks: {}, docs: {}, plans: {} };
  // Each kind is rebuilt only when its two homes changed, and keeps its object
  // otherwise, so the matchers' per-object caches (scopedRecords) hold across
  // palette opens.
  return {
    // Only real work: no suggestion waiting on triage, no unpromoted insight
    // (the store holds both; the boards never show them).
    tasks: mergedById("tasks", idx.tasks, s.tasks, (t: any) => isActiveTask(t)),
    docs: mergedById("docs", idx.docs, s.docs),
    plans: mergedById("plans", idx.plans, s.plans),
  };
}

const _merged = new Map<string, { index: unknown; store: unknown; byId: Record<string, any> }>();
function mergedById(kind: string, index: Record<string, any> | undefined, store: Record<string, any> | undefined, keep?: (row: any) => boolean): Record<string, any> {
  const hit = _merged.get(kind);
  if (hit && hit.index === index && hit.store === store) return hit.byId;
  const byId: Record<string, any> = {};
  for (const row of mergeEntityRows(index, store)) if (!keep || keep(row)) byId[String(row._id)] = row;
  _merged.set(kind, { index, store, byId });
  return byId;
}

/** The search index as the everyday surfaces see it: every scope's notes and
 *  plans, and only the to-dos the human's board shows. */
export function humanSearchIndex(s: Parameters<typeof searchIndexOf>[0]): ReturnType<typeof searchIndexOf> {
  const all = searchIndexOf(s);
  return { ...all, tasks: Object.fromEntries(Object.entries(all.tasks).filter(([, t]) => isOnHumanBoard(t as any))) };
}

/** Open to-dos before closed ones, each kind keeping its rank. */
export function openTasksFirst<T extends { status?: string }>(rows: readonly T[]): T[] {
  const closed = (t: T) => t.status === "done" || t.status === "dropped";
  return [...rows.filter((t) => !closed(t)), ...rows.filter(closed)];
}

/** The kinds a query can name by their own word. */
export type SearchKind = "task" | "doc" | "routine";

const KIND_WORDS: Record<SearchKind, readonly string[]> = {
  task: ["to-do", "todo", "to do", "task"],
  doc: ["note", "doc", "document"],
  routine: ["routine", "schedule", "reminder", "trigger"],
};

/** The shortest start of a kind word that names the kind ("rou", "not"),
 *  so the list shows while the word is still being typed. */
const KIND_PREFIX_MIN = 3;

/** The kind a query names by its word, its plural or a start of it of
 *  KIND_PREFIX_MIN letters or more ("routines", "to-d", "rou"), or null. A
 *  person who types the kind of thing they want is asking to see their
 *  things of that kind. */
export function kindOfQuery(query: string): SearchKind | null {
  const q = query.trim().toLowerCase().replace(/s$/, "");
  if (!q) return null;
  for (const kind of Object.keys(KIND_WORDS) as SearchKind[]) if (KIND_WORDS[kind].includes(q)) return kind;
  if (q.length < KIND_PREFIX_MIN) return null;
  for (const kind of Object.keys(KIND_WORDS) as SearchKind[]) if (KIND_WORDS[kind].some((w) => w.startsWith(q))) return kind;
  return null;
}

/** A query that names `kind` lists that kind: its title hits first, then the
 *  rest, newest first, up to `cap`. Any other query keeps its hits. */
function withKindRows<T extends { _id?: unknown }>(hits: T[], listed: () => T[], named: boolean, cap: number): T[] {
  if (!named) return hits;
  const seen = new Set(hits.map((r) => String(r._id)));
  return [...hits, ...listed().filter((r) => !seen.has(String(r._id)))].slice(0, cap);
}

/** Tasks, plans and docs a query names, each ranked and capped, as every
 *  search surface groups them: dropped tasks, abandoned plans and plan-type
 *  docs left out. A query that is a kind's word ("notes") lists that kind. */
// Module-level, so each exclusion is one function and its scoped rows cache.
const droppedTask = (t: MentionRecord) => t.status === "dropped";
const planDoc = (d: MentionRecord) => d.doc_type === "plan";
const abandonedPlan = (p: MentionRecord) => p.status === "abandoned";

export function matchMentionGroups(
  index: { tasks: Record<string, any>; docs: Record<string, any>; plans: Record<string, any> },
  query: string,
  teamId: string | undefined,
  cap: number,
  browse: { task?: boolean; doc?: boolean; plan?: boolean } = {},
): { tasks: MentionRecord[]; docs: MentionRecord[]; plans: MentionRecord[] } {
  const kind = kindOfQuery(query);
  return {
    tasks: withKindRows(matchEntities(index.tasks, query, teamId, cap, droppedTask, browse.task), () => matchEntities(index.tasks, "", teamId, cap, droppedTask, true), kind === "task", cap),
    docs: withKindRows(matchEntities(index.docs, query, teamId, cap, planDoc, browse.doc), () => matchEntities(index.docs, "", teamId, cap, planDoc, true), kind === "doc", cap),
    plans: matchEntities(index.plans, query, teamId, cap, abandonedPlan, browse.plan),
  };
}

/** Routines a query names, best first: by title or instruction, else by
 *  short id; ended routines left out. Queries under two characters match
 *  nothing, and a query that is the kind's word ("routines") lists them all,
 *  newest first, after any title hit. The palette and the search page read
 *  this one matcher. */
const _routineHits = new WeakMap<object, { q: string; hits: readonly unknown[] }>();

export function matchRoutines<T extends { title?: string; prompt?: string; short_id?: string; status?: string; updated_at?: number; _creationTime?: number }>(rows: readonly T[], query: string, cap: number): T[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const listAll = kindOfQuery(q) === "routine";
  // A query that extends the last one over the same rows searches only the
  // last one's hits, unless it lists every routine.
  const last = _routineHits.get(rows);
  const scan = !listAll && last && q.startsWith(last.q) ? (last.hits as T[]) : rows;
  const hits: T[] = [];
  const ranked: Array<{ t: T; rank: number }> = [];
  for (const t of scan) {
    if (t.status === "completed" || t.status === "cancelled") continue;
    let rank = Math.min(matchScore(t.title || "", q), matchScore(t.prompt || "", q));
    if (rank === Infinity) {
      if (t.short_id?.toLowerCase().includes(q)) rank = 50;
      else if (listAll) rank = 100;
      else continue;
    }
    hits.push(t);
    ranked.push({ t, rank });
  }
  _routineHits.set(rows, { q, hits });
  ranked.sort((a, b) => a.rank - b.rank || (b.t.updated_at || b.t._creationTime || 0) - (a.t.updated_at || a.t._creationTime || 0));
  return ranked.slice(0, cap).map((r) => r.t);
}

/** Rows a query names by any of their words, best first, capped: each row's
 *  rank is its best field (matchScore: every typed word, in any order), the
 *  newest wins a tie. The org's objects and published pages are few, so a
 *  scan of the store's rows answers them as the person types. */
export function matchRows<T>(rows: readonly T[], query: string, fields: (row: T) => Array<string | null | undefined>, cap: number, at: (row: T) => number = () => 0): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const ranked: Array<{ row: T; rank: number }> = [];
  for (const row of rows) {
    let rank = Infinity;
    for (const f of fields(row)) if (f) rank = Math.min(rank, matchScore(f, q));
    if (rank !== Infinity) ranked.push({ row, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || at(b.row) - at(a.row));
  return ranked.slice(0, cap).map((r) => r.row);
}

/** Projects by title or short id. */
export function matchProjects<T extends { title?: string; short_id?: string; updated_at?: number }>(rows: readonly T[], query: string, cap: number): T[] {
  return matchRows(rows, query, (p) => [p.title, p.short_id], cap, (p) => p.updated_at ?? 0);
}

/** Goals by title or short id; a dropped goal is not offered. */
export function matchGoals<T extends { title?: string; short_id?: string; status?: string; updated_at?: number }>(rows: readonly T[], query: string, cap: number): T[] {
  return matchRows(rows.filter((g) => g.short_id && g.status !== "dropped"), query, (g) => [g.title, g.short_id], cap, (g) => g.updated_at ?? 0);
}

/** Roles by name, `@handle` as written, or short id; a retired role is not offered. */
export function matchRoles<T extends { name?: string; handle?: string; short_id?: string; status?: string }>(rows: readonly T[], query: string, cap: number): T[] {
  return matchRows(rows.filter((r) => r.status !== "retired"), query.trim().replace(/^@/, ""), (r) => [r.name, r.handle, r.short_id], cap);
}
