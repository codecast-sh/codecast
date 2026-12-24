// Which tracker a task lives in, as pure rules. The phone reads this file too,
// so it imports nothing (no React, no store).
//
// Nothing here is a second copy of anything: a task already records its
// tracker (`external.provider`; none = codecast's own task) and the container
// it came from (`external.source_id`, else the repo, team or project it names).
// The workspace's sources (issue_sync_sources) name those containers.

/** The tracker of a task that has no `external`. */
export const CODECAST_TRACKER = "codecast";

type TrackerExternal = {
  provider: string;
  source_id?: string;
  repo?: string;
  team_key?: string;
  project_id?: string;
};

export type TrackerTask = { external?: TrackerExternal | null };

/** A synced source, as far as the tracker rules read it. */
export type TrackerSource = { _id: string; provider: string; kind?: string; name?: string };

/** One container of a tracker a list can narrow to. */
export type TrackerScope = { key: string; label: string };

export const trackerOf = (t: TrackerTask): string => t.external?.provider || CODECAST_TRACKER;

/** The container a task came from: "" for a task that does not say. */
export function trackerScopeOf(t: TrackerTask): string {
  const e = t.external;
  return e ? e.source_id || e.repo || e.team_key || e.project_id || "" : "";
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
  return rows.filter((t) => picked.includes(trackerOf(t)) && (!narrow || trackerScopeOf(t) === narrow));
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
 *  (it is a place to look); a row whose source is gone lists under the name
 *  the row itself records. */
export function trackerScopes(rows: TrackerTask[], sources: TrackerSource[], tracker: string): TrackerScope[] {
  if (tracker === CODECAST_TRACKER) return [];
  const byKey = new Map<string, string>();
  for (const s of sources) if (s.provider === tracker && s.name) byKey.set(s._id, s.name);
  for (const t of rows) {
    if (trackerOf(t) !== tracker) continue;
    const key = trackerScopeOf(t);
    if (key && !byKey.has(key)) byKey.set(key, t.external?.repo || t.external?.team_key || t.external?.project_id || key);
  }
  return [...byKey].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label));
}

/** What a tracker's containers are called: a repository, a team, a project,
 *  or "Source" when the tracker mixes kinds. */
export function trackerScopeNoun(sources: Pick<TrackerSource, "provider" | "kind">[], tracker: string): "Repository" | "Team" | "Project" | "Source" {
  const nouns = new Set(
    sources.filter((s) => s.provider === tracker).map((s) => (s.kind?.endsWith("_repo") ? "Repository" : s.kind?.endsWith("_team") ? "Team" : "Project")),
  );
  return nouns.size === 1 ? ([...nouns][0] as "Repository" | "Team" | "Project") : "Source";
}
