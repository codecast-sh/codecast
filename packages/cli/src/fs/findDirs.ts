/**
 * Folder search for the project picker: the directories under home whose name
 * matches the typed text, for a person who knows a project's name but not where
 * it lives. The walk covers MAX_DEPTH levels under home (~/code/x,
 * ~/src/org/x), skips dot folders, Library, media and dependency folders (and
 * on macOS Downloads; Desktop and Documents are searched), and is kept
 * for a minute so every keystroke of one search reuses it. On a laptop home it
 * is a few thousand folders in ~0.1s.
 */

import * as fs from "fs";
import * as path from "path";
import { kept } from "./browseHttp.js";
import { gitInfoOf } from "./checkoutOf.js";

const MAX_DEPTH = 4;
const MAX_DIRS = 50_000;
const WALK_TTL_MS = 60_000;
const LIMIT = 12;
const SKIP = new Set([
  "Library", "Applications", "Pictures", "Music", "Movies",
  "node_modules", "dist", "build", "target", "vendor", "__pycache__",
]);
// macOS guards Desktop, Documents and Downloads behind a privacy prompt per app.
// People keep projects on Desktop and in Documents, so the walk reads those two:
// the first search asks "codecast wants to access…" once for each. A read under
// an unanswered prompt blocks (holding one of libuv's four file threads), so the
// walk waits for a guarded folder at most GUARDED_WAIT_MS and goes on without it,
// never starts a second read while one is pending, and walks again once the
// answer lets it through. A denied read fails like any unreadable folder.
// Downloads stays unread: a third prompt for a folder nobody keeps projects in.
const darwin = process.platform === "darwin";
const GUARDED = darwin ? ["Desktop", "Documents"] : [];
const UNREAD = darwin ? new Set(["Downloads"]) : new Set<string>();
const GUARDED_WAIT_MS = 1_000;
const guardedReads = new Map<string, Promise<fs.Dirent[]>>();

export interface FoundDir {
  name: string;
  path: string;
  /** A `.git` lives directly inside (a directory, or a linked worktree's file). */
  repo: boolean;
  /** For a linked worktree, the checkout it was made from. */
  checkout?: string;
}

let walk: { at: number; home: string; dirs: Promise<string[]> } | null = null;

/** A guarded folder's entries, or none when its read is still waiting on the
 *  person (this walk's after GUARDED_WAIT_MS, or an earlier walk's). Throws
 *  when the read is denied. */
async function readGuarded(dir: string): Promise<fs.Dirent[]> {
  if (guardedReads.has(dir)) return [];
  const read = fs.promises.readdir(dir, { withFileTypes: true });
  guardedReads.set(dir, read);
  let late = false;
  read.then(
    () => {
      guardedReads.delete(dir);
      if (late) walk = null;
    },
    () => guardedReads.delete(dir),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), GUARDED_WAIT_MS); });
  const entries = await Promise.race([read, waited]).finally(() => clearTimeout(timer));
  if (entries) return entries;
  late = true;
  return [];
}

async function walkHome(home: string): Promise<string[]> {
  const out: string[] = [];
  const guarded = new Set(GUARDED.map((name) => path.join(home, name)));
  let level = [home];
  for (let depth = 1; depth <= MAX_DEPTH && level.length && out.length < MAX_DIRS; depth++) {
    const next: string[] = [];
    await Promise.all(level.map(async (dir) => {
      let entries: fs.Dirent[];
      try {
        entries = guarded.has(dir) ? await readGuarded(dir) : await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name)) continue;
        if (depth === 1 && UNREAD.has(e.name)) continue;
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

/** Folders under `home` whose name matches `query` (nameMatches), best first: an exact
 *  name, then names that start with it (the folder being typed toward), then
 *  repositories, then the shallower path, the order the picker's listing of
 *  one folder uses. A query holding a slash is a path, which the listing route
 *  answers. `keep` leaves out the folders it answers no for. */
export async function findDirs(query: string, home: string, keep?: (folder: string) => Promise<boolean>): Promise<FoundDir[]> {
  const q = query.trim().toLowerCase();
  if (!q || q.includes("/")) return [];
  const matches = (await cachedWalk(home)).filter((p) => nameMatches(path.basename(p).toLowerCase(), q));
  const hits = (await kept(matches, (p) => p, keep)).slice(0, 200);
  const found: FoundDir[] = await Promise.all(hits.map(async (p) => ({ name: path.basename(p), path: p, ...(await gitInfoOf(p)) })));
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
