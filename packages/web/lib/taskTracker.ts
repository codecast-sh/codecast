// Which tracker a task lives in, as pure rules. The phone reads this file too,
// so it imports nothing (no React, no store).
//
// Nothing here is a second copy of anything: a task already records its
// tracker (`external.provider`; none = codecast's own task) and the repo,
// project and team it is in, by the provider's own ids. A workspace source
// (issue_sync_sources) names one of those by the same id (`external_id`), so a
// place keeps its key when its source is removed and connected again.

/** The tracker of a task that has no `external`. */
export const CODECAST_TRACKER = "codecast";

type TrackerExternal = {
  provider: string;
  repo?: string;
  team_key?: string;
  team_id?: string;
  project_id?: string;
};

export type TrackerTask = { external?: TrackerExternal | null };

/** A synced source, as far as the tracker rules read it. */
export type TrackerSource = { external_id: string; provider: string; kind?: string; name?: string };

/** One container of a tracker a list can narrow to. */
export type TrackerScope = { key: string; label: string };

export const trackerOf = (t: TrackerTask): string => t.external?.provider || CODECAST_TRACKER;

/** The places a task is in: its repo, or its project and team. A Linear issue
 *  is in both, so it shows under either one when both are connected. */
export function trackerScopesOf(t: TrackerTask): string[] {
  const e = t.external;
  return e ? [e.repo, e.project_id, e.team_id, e.team_key].filter((k): k is string => !!k) : [];
}

/** The place a task is listed under when no connected source names one, by what a person can read. */
const ownPlace = (t: TrackerTask): string => t.external?.repo || t.external?.team_key || t.external?.project_id || "";

/** What a project is called when nothing left in the workspace names it. */
export const REMOVED_PROJECT = "Removed project";

/**
 * What to call a place no source names: a repository or a team key reads as it is, a team's id as the key its rows
 * record. A project is recorded by its id alone, so once its source is gone there is no name left to show.
 */
export function unlistedPlaceLabel(rows: TrackerTask[], tracker: string, key: string): string {
  if (key.includes("/")) return key;
  for (const t of rows) {
    const e = trackerOf(t) === tracker ? t.external : null;
    if (e?.team_key && (e.team_key === key || e.team_id === key)) return e.team_key;
  }
  return /^[A-Z][A-Z0-9_]{0,9}$/.test(key) ? key : REMOVED_PROJECT;
}

/** A filter value is a comma list of tracker ids. */
export const parseTrackerFilter = (v: string | undefined | null): string[] => (v ? v.split(",").filter(Boolean) : []);

/**
 * The rows the Tracker filter keeps. No tracker picked keeps everything; the
 * scope narrows only when exactly one tracker is picked, so a stale scope from
 * a wider selection never hides rows.
 */
export function tasksForTracker<T extends TrackerTask>(rows: T[], trackerFilter: string, scope = ""): T[] {
  const picked = parseTrackerFilter(trackerFilter);
  if (picked.length === 0) return rows;
  const narrow = picked.length === 1 ? scope : "";
  return rows.filter((t) => picked.includes(trackerOf(t)) && (!narrow || trackerScopesOf(t).includes(narrow)));
}

/** The scope belongs to one tracker: it stays only while that tracker is the
 *  one pick, before and after the change. */
export function keepsTrackerScope(before: string, after: string): boolean {
  const was = parseTrackerFilter(before);
  const now = parseTrackerFilter(after);
  return was.length === 1 && now.length === 1 && was[0] === now[0];
}

/** A place (a repository, a team, a project) belongs to the workspace it was
 *  picked in. A switch is two resolved workspace keys that differ: a key that
 *  is not known yet (the viewer has not loaded) is no switch, nor is the first
 *  key a screen sees. The tracker stays, only the place goes. */
export const workspaceSwitched = (before: string | null, after: string | null): boolean => before !== null && after !== null && before !== after;

/**
 * Whether the rows of a list name their tracker. True: it mixes trackers, so
 * every row names its own (codecast's too). False: the group header or the one
 * picked tracker already says it. Unset leaves rows as they always were: rows
 * that happen to share a tracker keep a synced row's mark, because nothing
 * else on the screen names it.
 */
export function rowTrackerMarks(shown: TrackerTask[], opts: { grouped: boolean; picked: number }): boolean | undefined {
  return opts.grouped || opts.picked === 1 ? false : mixesTrackers(shown) || undefined;
}

/** Rank by the shared provider order: codecast first, then the providers in
 *  `order`, then anything the list does not know, by name. */
export function trackerRank(order: readonly string[], id: string): number {
  if (id === CODECAST_TRACKER) return -1;
  const i = order.indexOf(id);
  return i < 0 ? order.length : i;
}

export const compareTrackers = (order: readonly string[], a: string, b: string): number =>
  trackerRank(order, a) - trackerRank(order, b) || a.localeCompare(b);

/**
 * The trackers this workspace uses. A provider counts when the workspace has a
 * source for it (paused included) or when any task row still carries it, so a
 * source that was disconnected while its tasks remain keeps its tracker. A
 * workspace that uses no tracker beside codecast gets an empty list: the
 * control is not drawn.
 *
 * `rows` and `sources` are the active workspace's own (a workspace switch
 * changes both at once); a cold cache holds neither and so offers nothing
 * until the rows or sources arrive.
 */
export function usedTrackers(rows: TrackerTask[], sources: Pick<TrackerSource, "provider">[], order: readonly string[]): string[] {
  const used = new Set<string>();
  for (const s of sources) used.add(s.provider);
  for (const t of rows) if (t.external) used.add(t.external.provider);
  if (used.size === 0) return [];
  used.add(CODECAST_TRACKER);
  return [...used].sort((a, b) => compareTrackers(order, a, b));
}

/** Rows per tracker, for the option counts. */
export function trackerCounts(rows: TrackerTask[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of rows) out[trackerOf(t)] = (out[trackerOf(t)] ?? 0) + 1;
  return out;
}

/** Whether the rows span more than one tracker: the case where every row
 *  names its own. */
export function mixesTrackers(rows: TrackerTask[]): boolean {
  let first: string | null = null;
  for (const t of rows) {
    const id = trackerOf(t);
    if (first === null) first = id;
    else if (id !== first) return true;
  }
  return false;
}

/** The containers of one tracker a list can narrow to, by what the rows and
 *  the workspace's sources record. A source that holds no row still lists
 *  (it is a place to look); a row that no listed source covers (its source is
 *  gone, or it was linked by hand) lists under the name the row itself records. */
export function trackerScopes(rows: TrackerTask[], sources: TrackerSource[], tracker: string): TrackerScope[] {
  if (tracker === CODECAST_TRACKER) return [];
  const byKey = new Map<string, string>();
  for (const s of sources) if (s.provider === tracker && s.name) byKey.set(s.external_id, s.name);
  for (const t of rows) {
    if (trackerOf(t) !== tracker || trackerScopesOf(t).some((k) => byKey.has(k))) continue;
    const key = ownPlace(t);
    if (key) byKey.set(key, unlistedPlaceLabel([t], tracker, key));
  }
  return [...byKey].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label));
}

/** Rows per place, for the option counts. */
export function trackerScopeCounts(rows: TrackerTask[], tracker: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of rows) if (trackerOf(t) === tracker) for (const k of new Set(trackerScopesOf(t))) out[k] = (out[k] ?? 0) + 1;
  return out;
}

/** What a tracker's containers are called: a repository, a team, a project,
 *  or "Place" when it mixes kinds or no source is left to say (the page's own
 *  Source filter asks where a task came from). */
export function trackerScopeNoun(sources: Pick<TrackerSource, "provider" | "kind">[], tracker: string): "Repository" | "Team" | "Project" | "Place" {
  const nouns = new Set(
    sources.filter((s) => s.provider === tracker).map((s) => (s.kind?.endsWith("_repo") ? "Repository" : s.kind?.endsWith("_team") ? "Team" : "Project")),
  );
  return nouns.size === 1 ? ([...nouns][0] as "Repository" | "Team" | "Project") : "Place";
}
