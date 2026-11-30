/**
 * Folder search for the project picker: the directories under home whose name
 * matches the typed text, for a person who knows a project's name but not where
 * it lives. The walk covers MAX_DEPTH levels under home (~/code/x,
 * ~/src/org/x), skips dot folders, Library, media and dependency folders (and
 * on macOS the prompt-guarded Desktop, Documents and Downloads), and is kept
 * for a minute so every keystroke of one search reuses it. On a laptop home it
 * is a few thousand folders in ~0.1s.
 */

import * as fs from "fs";
import * as path from "path";

const MAX_DEPTH = 4;
const MAX_DIRS = 50_000;
const WALK_TTL_MS = 60_000;
const LIMIT = 12;
const SKIP = new Set([
  "Library", "Applications", "Pictures", "Music", "Movies",
  "node_modules", "dist", "build", "target", "vendor", "__pycache__",
]);
// macOS guards these three behind a privacy prompt per app: reading one from the
// daemon would raise up to three "codecast wants to access…" dialogs on the
// first name typed, and stall the walk until they are answered. A project in
// one stays reachable by typing its path, which the person chose to open.
const PROMPTED = process.platform === "darwin" ? new Set(["Desktop", "Documents", "Downloads"]) : new Set<string>();

export interface FoundDir {
  name: string;
  path: string;
  /** A `.git` lives directly inside — the folder is a repository root. */
  repo: boolean;
}

let walk: { at: number; home: string; dirs: Promise<string[]> } | null = null;

async function walkHome(home: string): Promise<string[]> {
  const out: string[] = [];
  let level = [home];
  for (let depth = 1; depth <= MAX_DEPTH && level.length && out.length < MAX_DIRS; depth++) {
    const next: string[] = [];
    await Promise.all(level.map(async (dir) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name)) continue;
        if (depth === 1 && PROMPTED.has(e.name)) continue;
        const child = path.join(dir, e.name);
        out.push(child);
        next.push(child);
      }
    }));
    level = next;
  }
  return out.slice(0, MAX_DIRS);
}

function cachedWalk(home: string): Promise<string[]> {
  if (walk && walk.home === home && Date.now() - walk.at < WALK_TTL_MS) return walk.dirs;
  const dirs = walkHome(home);
  walk = { at: Date.now(), home, dirs };
  dirs.catch(() => { walk = null; });
  return dirs;
}

// The pickers' match rule (matchesProjectQuery in packages/web/lib/utils.ts):
// the text starts the name or one of its words ("mobile" → union-mobile),
// never mid-word ("esi" does not match sit-design).
function nameMatches(name: string, q: string): boolean {
  return name.startsWith(q) || name.split(/[-_.]/).some((seg) => seg.startsWith(q));
}

async function hasGit(dir: string): Promise<boolean> {
  try {
    await fs.promises.access(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/** Folders under `home` whose name matches `query` (nameMatches), best first: an exact
 *  name, then names that start with it (the folder being typed toward), then
 *  repositories, then the shallower path, the order the picker's listing of
 *  one folder uses. A query holding a slash is a path, which the listing route
 *  answers. */
export async function findDirs(query: string, home: string): Promise<FoundDir[]> {
  const q = query.trim().toLowerCase();
  if (!q || q.includes("/")) return [];
  const hits = (await cachedWalk(home)).filter((p) => nameMatches(path.basename(p).toLowerCase(), q)).slice(0, 200);
  const found = await Promise.all(hits.map(async (p) => ({ name: path.basename(p), path: p, repo: await hasGit(p) })));
  const rank = (d: FoundDir) => {
    const n = d.name.toLowerCase();
    return [Number(n !== q), Number(!n.startsWith(q)), Number(!d.repo), d.path.split("/").length];
  };
  return found
    .sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return a.name.localeCompare(b.name);
    })
    .slice(0, LIMIT);
}

/** Forget the cached walk (tests). */
export function resetFindDirs(): void {
  walk = null;
}
