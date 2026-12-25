/**
 * What this host notes of the trees on its never-touch list (treePolicy.ts) while they stand: `~/.codecast/held-trees.json`.
 *
 * Trash an older codecast made does not say where it stood, and the name git gave the tree is often another
 * one: `change-ct-11` for a second `change-ct-1`, the slot's name for a tree from the warm pool. Nor does it say what
 * was checked out, once its git directory is pruned. A rename keeps a folder's identity, so noting which folder stands
 * at each listed path, and its HEAD, tells both later, whoever trashed it and on whatever version.
 *
 * The daemon notes every minute (heldTrash.ts), and `cast ws hold` as it lists. Trash that neither says where it stood
 * nor is a noted folder is kept for as long as any listed path is missing: it may be that tree, and room on the disk is
 * worth less than the work in it.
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

export const heldRecordFile = () => codecastPath("held-trees.json");

/** The noted trees by folder. None yet, or unreadable, is none: then no trash is known, and all that may be a listed tree is kept. */
function readRecord(): Record<string, NotedTree> {
  try {
    return JSON.parse(fs.readFileSync(heldRecordFile(), "utf-8"))?.trees ?? {};
  } catch {
    return {};
  }
}

/** A folder's identity without the disk's number, which a reboot can change; with it on a disk that tells no birth time. */
function folderKey(dir: string): string | null {
  const id = folderIdentity(dir);
  return id && !id.endsWith(":0") ? id.slice(id.indexOf(":") + 1) : id;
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

/** The listed paths that stand and the worktrees they stand in, with the git directory each names. Trash listed by its own path is no tree's place. */
export function standingHeld(): { at: string; gitDir: string | null }[] {
  const listed = listedPaths();
  const found = new Map<string, string | null>();
  const seen = new Set<string>();
  for (const p of listed) {
    if (!fs.existsSync(p)) continue;
    for (let at = p; (at === p || !seen.has(at)) && at !== path.dirname(at); at = path.dirname(at)) {
      seen.add(at);
      if (path.basename(at).startsWith(TRASH_PREFIX)) break;
      const gitDir = linkedGitDir(at);
      if (at === p || gitDir) found.set(at, gitDir);
    }
  }
  return [...found].map(([at, gitDir]) => ({ at, gitDir }));
}

/** Note each listed tree that stands. Writes only what changed. */
export function noteHeldTrees(): void {
  if ("unreadable" in readTreePolicy()) return; // an unreadable list drops nothing noted
  const listed = listedPaths();
  const was = readRecord();
  const trees = Object.fromEntries(Object.entries(was).filter(([, t]) => listed.has(t.path) || [...listed].some((p) => p.startsWith(`${t.path}/`))));
  for (const { at } of standingHeld()) {
    const id = folderKey(at);
    if (!id) continue;
    const own = ownGitDir(at);
    let head: string | null = null;
    try { head = own && fs.readFileSync(path.join(own, "HEAD"), "utf-8").trim(); } catch { /* its git directory is gone */ }
    trees[id] = { path: at, head: head ?? (trees[id]?.path === at ? trees[id].head : null) };
  }
  if (JSON.stringify(trees) !== JSON.stringify(was)) writeFileAtomic(heldRecordFile(), `${JSON.stringify({ trees }, null, 2)}\n`);
}

/** What was noted of the folder now at `dir`, by its identity. */
export function notedTree(dir: string): NotedTree | null {
  const id = folderKey(dir);
  return (id && readRecord()[id]) || null;
}

/** Where the tree in `trash` stood if git named it after its folder, or null. */
export function namedPathOf(trash: string): string | null {
  const gitDir = linkedGitDir(trash);
  return gitDir && realSpelling(path.join(path.dirname(trash), path.basename(gitDir)));
}

/** Why the list keeps `trash` that does not say where it stood, or null. */
export function unassignedHeld(trash: string): string | null {
  const at = notedTree(trash)?.path;
  if (at) return heldReason(at);
  const named = namedPathOf(trash);
  const held = named && heldReason(named);
  if (held) return held;
  const gone = missingHeld();
  return gone.length ? `nothing says where it stood, and it may be a tree on this host's never-touch list that is gone (${gone.join(", ")})` : null;
}
