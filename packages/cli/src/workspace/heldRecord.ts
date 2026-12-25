/**
 * What this host notes of the trees on its never-touch list (treePolicy.ts) while they stand: `~/.codecast/held-trees.json`.
 *
 * Trash says little of where it stood. A run's end leaves no mark in it, and the name git gave the tree is often another
 * one: `change-ct-11` for a second `change-ct-1`, the slot's name for a tree from the warm pool. Nor does it say what
 * was checked out, once its git directory is pruned. A rename keeps a folder's identity, so noting which folder stands
 * at each listed path, and its HEAD, tells both later, whoever trashed it and on whatever version.
 *
 * The daemon notes every minute (heldTrash.ts), and `cast ws hold` as it lists. A path that was gone before it was ever
 * noted has the time it was first missed: trash from before then may be that tree, and is kept.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { folderIdentity, linkedGitDir, ownGitDir } from "./gitDirPlace.js";
import { TRASH_PREFIX } from "./trash.js";
import { heldReason, readTreePolicy, realSpelling } from "./treePolicy.js";

/** `head`: HEAD's text, `ref: refs/heads/<branch>` or a commit; null when it is no linked worktree. */
export type NotedTree = { path: string; head: string | null };
type HeldRecord = { trees: Record<string, NotedTree>; missing: Record<string, number> };

export const heldRecordFile = () => codecastPath("held-trees.json");

function readRecord(): HeldRecord {
  try {
    const raw = JSON.parse(fs.readFileSync(heldRecordFile(), "utf-8"));
    return { trees: raw?.trees ?? {}, missing: raw?.missing ?? {} };
  } catch {
    return { trees: {}, missing: {} }; // none yet, or unreadable: then every missing path counts as never noted
  }
}

/** The listed paths, as the disk spells them; none when the list cannot be read (then everything is held anyway). */
export function listedPaths(): Set<string> {
  const policy = readTreePolicy();
  return new Set("unreadable" in policy ? [] : policy.hold.paths.map((h) => realSpelling(h.path)));
}

/** The topmost folder missing on the way to `p`, or null when `p` stands. */
function missingFrom(p: string): string | null {
  if (fs.existsSync(p)) return null;
  let at = p;
  while (!fs.existsSync(path.dirname(at))) at = path.dirname(at);
  return at;
}

/** The trees that are gone and that the list names, or names a path in. */
export const missingHeld = (listed = listedPaths()): string[] => [...new Set([...listed].map(missingFrom))].filter((p): p is string => !!p);

/** Note each listed path that stands, and each worktree it stands in. Trash listed by its own path is no tree's place. Writes only what changed. */
export function noteHeldTrees(now = Date.now()): void {
  if ("unreadable" in readTreePolicy()) return; // an unreadable list drops nothing noted
  const listed = listedPaths();
  const was = readRecord();
  const trees = Object.fromEntries(Object.entries(was.trees).filter(([, t]) => listed.has(t.path) || [...listed].some((p) => p.startsWith(`${t.path}/`))));
  const seen = new Set<string>();
  for (const p of listed) {
    if (!fs.existsSync(p)) continue;
    for (let at = p; (at === p || !seen.has(at)) && at !== path.dirname(at); at = path.dirname(at)) {
      seen.add(at);
      if (path.basename(at).startsWith(TRASH_PREFIX)) break;
      const gitDir = linkedGitDir(at);
      const own = gitDir && ownGitDir(at);
      const id = at === p || gitDir ? folderIdentity(at) : null;
      if (!id) continue;
      let head: string | null = null;
      try { head = own && fs.readFileSync(path.join(own, "HEAD"), "utf-8").trim(); } catch { /* its git directory is gone */ }
      trees[id] = { path: at, head: head ?? (trees[id]?.path === at ? trees[id].head : null) };
    }
  }
  const noted = new Set(Object.values(trees).map((t) => t.path));
  const missing = Object.fromEntries(missingHeld(listed).filter((p) => !noted.has(p)).map((p) => [p, was.missing[p] ?? now]));
  const record = { trees, missing };
  if (JSON.stringify(record) !== JSON.stringify(was)) writeFileAtomic(heldRecordFile(), `${JSON.stringify(record, null, 2)}\n`);
}

/** What was noted of the folder now at `dir`, by its identity. */
export function notedTree(dir: string): NotedTree | null {
  const id = folderIdentity(dir);
  return (id && readRecord().trees[id]) || null;
}

/** Where the tree in unmarked `trash` stood if git named it after its folder, or null. */
export function namedPathOf(trash: string): string | null {
  const gitDir = linkedGitDir(trash);
  return gitDir && realSpelling(path.join(path.dirname(trash), path.basename(gitDir)));
}

/** The listed trees missing beside `trash` that it may be: never noted, and missed no earlier than it was trashed. */
export function maybeTreesOf(trash: string): string[] {
  const { trees, missing } = readRecord();
  const noted = new Set(Object.values(trees).map((t) => t.path));
  const dir = realSpelling(path.dirname(trash));
  const at = fs.statSync(trash, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return missingHeld().filter((p) => path.dirname(p) === dir && !noted.has(p) && at <= (missing[p] ?? Infinity));
}

/** Whether the list covers the tree in unmarked `trash`, or may: what cannot be told is kept. */
export function unmarkedHeld(trash: string): boolean {
  const noted = notedTree(trash);
  if (noted) return !!heldReason(noted.path);
  const named = namedPathOf(trash);
  return (!!named && !!heldReason(named)) || maybeTreesOf(trash).length > 0;
}
