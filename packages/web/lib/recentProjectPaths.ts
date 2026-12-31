import { repoName } from "./machinePicker";
import { checkoutRootOfPath, deepestRootHolding } from "@codecast/shared/contracts";

export type RecentProjectPath = {
  path: string;
  count: number;
  lastActive: number;
  suggested?: boolean;
};

// A recent-project row. `suggested` marks a padding entry — a root the picked
// machine has but has no session history in, so it reads dimmer than a real recent.
export type RecentProject = RecentProjectPath & {
  /** repositoryKeyOfRemote of the folder's checkout; absent for a plain folder. */
  repository?: string;
  /** The repository's checkouts on the person's other machine layouts; `path` is the most used. */
  checkouts?: string[];
  /** The team a session started here is shared with, by the folder's rule or its repository's; null for only me. */
  team_id?: string | null;
  team_name?: string | null;
};

/** The team a session started in this folder belongs to, by the project list: null for only me, undefined for a folder no project lists. */
export function folderTeam(projects: ReadonlyArray<Pick<RecentProject, "path" | "checkouts" | "team_id">>, path: string | null | undefined): string | null | undefined {
  if (!path) return undefined;
  return (projects.find((p) => p.path === path) ?? projects.find((p) => p.checkouts?.includes(path)))?.team_id;
}

type ProjectSession = {
  user_id?: string;
  project_path?: string;
  git_root?: string;
  updated_at?: number;
};

// Stable primitive for Zustand selectors. Minute-bucketing retains meaningful
// recent ordering without making the always-mounted picker re-render on each
// per-second working-session heartbeat.
export function recentProjectSessionKey(session: ProjectSession): string {
  return JSON.stringify([
    session.user_id ?? "",
    session.project_path || session.git_root || "",
    Math.floor((session.updated_at ?? 0) / 60_000),
  ]);
}

const keyOfRow = new WeakMap<object, string>();
let keysFor: Record<string, ProjectSession> | null = null;
let keysOut: string[] = [];

/** Every loaded session's key, recomputed only when the collection changed and only for the rows that did: the picker's selector runs on every store write. */
export function recentProjectSessionKeys(sessions: Record<string, ProjectSession>): string[] {
  if (sessions === keysFor) return keysOut;
  const out: string[] = [];
  for (const row of Object.values(sessions)) {
    let key = keyOfRow.get(row);
    if (key === undefined) keyOfRow.set(row, (key = recentProjectSessionKey(row)));
    out.push(key);
  }
  keysFor = sessions;
  keysOut = out;
  return out;
}

export function recentProjectPathsFromSessionKeys(
  keys: string[],
  currentUserId: string | null | undefined,
  machineRoots: Iterable<string> = [],
): RecentProjectPath[] {
  return recentProjectPathsFromSessions(keys.map((key) => {
    const [user_id, project_path, updatedMinute] = JSON.parse(key) as [string, string, number];
    return { user_id, project_path, updated_at: updatedMinute * 60_000 };
  }), currentUserId, machineRoots);
}

/**
 * The project a session's folder counts toward: worktrees fold into their
 * repository (checkoutRootOfPath), and a folder inside one of the machines'
 * project folders (a repo subdir, a plain subfolder like
 * ~/src/video-runs/gen-04) folds into the deepest one holding it.
 */
export function projectRootOf(raw: string, machineRoots: Iterable<string> = []): string {
  const path = checkoutRootOfPath(raw);
  return deepestRootHolding(path, machineRoots) ?? path;
}

/**
 * deepestRootHolding for many paths against one set of roots: each lookup
 * walks the path's ancestors, so it costs the path's depth, not the number of
 * roots (a person's machines report well over a thousand).
 */
export function rootHolder(roots: Iterable<string>): (path: string) => string | null {
  const set = new Set<string>();
  for (const raw of roots) {
    const root = raw.replace(/\/+$/, "");
    if (root) set.add(root);
  }
  return (path) => {
    if (set.size === 0) return null;
    let p = path.replace(/\/+$/, "");
    while (p) {
      if (set.has(p)) return p;
      const cut = p.lastIndexOf("/");
      if (cut <= 0) return null;
      p = p.slice(0, cut);
    }
    return null;
  };
}

const noRoots = () => null;

function usableRecentPath(raw: string, holder: (path: string) => string | null): string | null {
  const checkout = checkoutRootOfPath(raw);
  const path = holder(checkout) ?? checkout;
  if (!path || /^\/(tmp|var|private\/tmp|private\/var)(\/|$)/.test(path)) return null;
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0 || (parts[0] === "root" && parts.length === 1)) return null;
  if ((parts[0] === "Users" || parts[0] === "home") && parts.length <= 2) return null;
  return path;
}

/**
 * Recover recent paths from the user's already-loaded session cache. This is a
 * deliberate fallback for startup / stale-daemon windows where the server's
 * device-root-filtered query is empty even though the inbox already contains
 * authoritative sessions the user ran in those folders.
 */
export function recentProjectPathsFromSessions(
  sessions: ProjectSession[],
  currentUserId: string | null | undefined,
  machineRoots: Iterable<string> = [],
): RecentProjectPath[] {
  if (!currentUserId) return [];
  const holder = rootHolder(machineRoots);
  const usable = new Map<string, string | null>();
  const byPath = new Map<string, RecentProjectPath>();
  for (const session of sessions) {
    if (session.user_id !== currentUserId) continue;
    const rawPath = session.project_path || session.git_root;
    if (!rawPath) continue;
    let path = usable.get(rawPath);
    if (path === undefined) usable.set(rawPath, (path = usableRecentPath(rawPath, holder)));
    if (!path) continue;
    const updated = session.updated_at ?? 0;
    const existing = byPath.get(path);
    if (existing) {
      existing.count += 1;
      existing.lastActive = Math.max(existing.lastActive, updated);
    } else {
      byPath.set(path, { path, count: 1, lastActive: updated });
    }
  }
  return [...byPath.values()].sort((a, b) => b.lastActive - a.lastActive);
}

/** Keep the server's ranked order, then fill any gaps from loaded own sessions. */
export function mergeRecentProjectPaths(
  server: RecentProjectPath[],
  local: RecentProjectPath[],
): RecentProjectPath[] {
  if (!server.length) return local;
  // The cache includes automated work and older sessions. Use it for discovery
  // only when we have the person's recent session counts.
  const seen = new Set(server.map((project) => project.path));
  const extra = local.filter((project) => !seen.has(project.path));
  return server.concat(extra.map((project) => ({ ...project, count: 0 })));
}

// A week of inactivity halves the weight of a project's session count.
// In log space the current time cancels out, so ranking needs no clock.
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
function projectUsageScore(project: RecentProject): number {
  return project.count > 0 ? Math.log2(project.count) + project.lastActive / WEEK_MS : -Infinity;
}

/** Keep the selected checkout visible at its usage rank alongside up to four alternatives. */
export function frequentProjectChips(
  projects: RecentProject[],
  currentPath?: string | null,
): RecentProject[] {
  const name = currentPath && repoName(currentPath).toLowerCase();
  const current = name ? projects.find((p) => repoName(p.path).toLowerCase() === name) : undefined;
  const ranked = projects
    .filter((p) => p === current || (!p.suggested && p.count > 0))
    .sort((a, b) => projectUsageScore(b) - projectUsageScore(a));
  const chips: RecentProject[] = [];
  let alternatives = 0;
  for (const project of ranked) {
    if (project === current && currentPath) chips.push({ ...project, path: currentPath });
    else if (alternatives++ < 4) chips.push(project);
  }
  if (currentPath && !current) chips.push({ path: currentPath, count: 0, lastActive: 0 });
  return chips;
}

/**
 * Browse order for the full picker: folders with real usage first, then the
 * machine-root suggestions as one trailing block (the UI draws its divider at
 * the first `suggested` entry).
 */
export function browseProjectOrder<T extends { path: string; suggested?: boolean }>(
  projects: T[],
): T[] {
  return [...projects.filter((p) => !p.suggested), ...projects.filter((p) => p.suggested)];
}

/**
 * Pads the person's ranked projects with every project folder their machines
 * report that no project names yet (marked `suggested`, count 0), so a folder
 * never opened through codecast stays one click away in the full picker. One
 * entry per folder name across all machines, like the list itself, in name
 * order so the padding holds still between renders.
 */
export function padWithMachineRoots<T extends RecentProjectPath>(
  projects: T[],
  machines: ReadonlyArray<{ local_project_roots?: string[] }>,
): Array<T | RecentProjectPath> {
  const name = (p: string) => (p.replace(/\/+$/, "").split("/").pop() ?? p).toLowerCase();
  const named = new Set(projects.map((p) => name(p.path)));
  const extra = new Map<string, string>();
  for (const m of machines) {
    for (const root of m.local_project_roots ?? []) {
      const key = name(root);
      if (!named.has(key) && !extra.has(key) && usableRecentPath(root, noRoots)) extra.set(key, root);
    }
  }
  if (extra.size === 0) return projects;
  const pad = [...extra].sort(([a], [b]) => a.localeCompare(b)).map(([, path]) => ({ path, count: 0, lastActive: 0, suggested: true }));
  return [...projects, ...pad];
}
