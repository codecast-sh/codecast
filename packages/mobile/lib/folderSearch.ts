// The new-session sheet's folder search past the recent session folders: the
// machine's checkouts (local_project_roots, which its daemon publishes on every
// heartbeat), and a new folder when a typed name matches nothing. The daemon
// creates a missing folder inside home when the session starts there.

const HOME_RE = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/;

/** Display-only "~" collapse. web/lib/utils' inferHomeDir sits beside
 *  window/document helpers, so the one-line version lives here rather than
 *  dragging that module into the Hermes bundle. */
export const displayPath = (p: string) => p.replace(HOME_RE, "~");

const folderName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const parentOf = (p: string) => p.replace(/\/+$/, "").replace(/\/[^/]*$/, "");

/** A typed "~/x" as the absolute path on the machine whose folders are known. */
export function expandHome(typed: string, known: string[]): string {
  if (!/^~(\/|$)/.test(typed)) return typed;
  const home = known.map((p) => p.match(HOME_RE)?.[1]).find(Boolean);
  return home ? home + typed.slice(1) : typed;
}

/** Checkouts whose folder name contains the query, name-prefix matches first,
 *  minus the ones the recents already list. */
export function checkoutMatches(roots: string[], query: string, listed: Set<string>): string[] {
  const q = query.toLowerCase();
  return roots
    .filter((r) => !listed.has(r) && folderName(r).toLowerCase().includes(q))
    .sort((a, b) => Number(!folderName(a).toLowerCase().startsWith(q)) - Number(!folderName(b).toLowerCase().startsWith(q)));
}

/** Where a new folder with this name goes: beside most of the machine's
 *  checkouts (else its recent folders). Null for a name that isn't one plain
 *  folder name, or when nothing says where code lives. */
export function newFolderPath(name: string, roots: string[], recents: string[]): string | null {
  if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") return null;
  const counts = new Map<string, number>();
  for (const p of roots.length ? roots : recents) {
    const parent = parentOf(p);
    if (HOME_RE.test(parent)) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [parent, n] of counts) if (!best || n > counts.get(best)!) best = parent;
  return best ? `${best}/${name}` : null;
}

export type FolderChip = { path: string; label: string; custom?: boolean; dim?: boolean };

// The row draws this many chips; search reaches the rest. The project list
// holds every folder the person's machines report (well over a thousand on
// some accounts), and a chip per folder re-rendered on every tap froze the
// sheet for seconds.
export const MAX_FOLDER_CHIPS = 24;

/**
 * The folder chips, web's ProjectSwitcher on a phone: the picked folder first
 * so it is always in view, then the recents. A query narrows them (rows match
 * on the ~-collapsed spelling too, and a name that starts with the query ranks
 * first), then adds the machine's checkouts no session ran in yet; a typed
 * path no chip names becomes an "open" chip, and a name nothing matches
 * exactly becomes a "create" chip (the daemon makes it).
 */
// An exact folder name first, so the cap never cuts it, then name prefixes.
const matchRank = (path: string, query: string) => {
  const name = folderName(path).toLowerCase();
  return name === query ? 0 : name.startsWith(query) ? 1 : 2;
};

export function folderChipList(
  projects: Array<{ path: string; suggested?: boolean }>,
  machineRoots: string[],
  folderQuery: string,
  projectPath: string,
): FolderChip[] {
  const typedPath = folderQuery.trim();
  const query = typedPath.toLowerCase();
  if (query) {
    const recentPaths = projects.map((p) => p.path);
    const chips: FolderChip[] = projects
      .filter((p) => p.path.toLowerCase().includes(query) || displayPath(p.path).toLowerCase().includes(query))
      .sort((x, y) => matchRank(x.path, query) - matchRank(y.path, query))
      .map((p) => ({ path: p.path, label: folderName(p.path), dim: p.suggested }));
    for (const root of checkoutMatches(machineRoots, query, new Set(recentPaths))) chips.push({ path: root, label: folderName(root) });
    chips.splice(MAX_FOLDER_CHIPS);
    if (/^[~/]/.test(typedPath)) {
      const full = expandHome(typedPath, [...machineRoots, ...recentPaths]);
      if (!chips.some((c) => c.path === full)) chips.unshift({ path: full, label: `open ${displayPath(full)}`, custom: true });
    } else if (!chips.some((c) => folderName(c.path).toLowerCase() === query)) {
      const created = newFolderPath(typedPath, machineRoots, recentPaths);
      if (created) chips.push({ path: created, label: `create ${displayPath(created)}`, custom: true });
    }
    return chips;
  }
  const current = projectPath.trim();
  const rest = projects
    .filter((p) => p.path !== current)
    .slice(0, MAX_FOLDER_CHIPS - (current ? 1 : 0))
    .map((p) => ({ path: p.path, label: folderName(p.path), dim: p.suggested }));
  return current ? [{ path: current, label: folderName(current) }, ...rest] : rest;
}
