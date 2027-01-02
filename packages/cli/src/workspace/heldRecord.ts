/**
 * What this host notes of the trees on its never-touch list (treePolicy.ts) while they stand: `~/.codecast/held-trees.json`.
 *
 * Trash an older codecast made does not say where it stood, and the name git gave the tree is often another
 * one: `change-ct-11` for a second `change-ct-1`, the slot's name for a tree from the warm pool. Nor does it say what
 * was checked out, once its git directory is pruned. A rename keeps a folder's identity, so noting which folder stands
 * at each listed path, and its HEAD, tells both later, whoever trashed it and on whatever version.
 *
 * The daemon notes every minute (heldTrash.ts), and `cast ws hold` as it lists. Trash that neither says where it stood
 * nor is a noted folder may be any listed tree, unless each of those has stood unbroken since before it was trashed.
 * Then it is marked and kept for good (trash.ts KEPT_PREFIX): room on the disk is worth less than the work in it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { folderIdentity, linkedGitDir, ownGitDir } from "./gitDirPlace.js";
import { TRASH_PREFIX } from "./trash.js";
import { heldReason, readTreePolicy, realSpelling } from "./treePolicy.js";

/**
 * `head`: HEAD's text, `ref: refs/heads/<branch>` or a commit; null when it is no linked worktree. `repo`: the checkout
 * whose worktree it is. `since`: from when on every look found it standing; null once one did not.
 */
export type NotedTree = { path: string; head: string | null; repo: string | null; since: number | null };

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

/** Whether this system moves a folder's birth back when its mtime is set to before it (a `touch`, an `rsync -t`): macOS does. Tests set it. */
export const birthMoves = { back: process.platform === "darwin" };

/**
 * The listed tree noted under the number of folder `id` with a later birth, which a birth moved back leaves; a folder
 * that took over the number is born later than noted instead. Two such notes prove nothing. Only to keep a tree by: what
 * may let one be deleted asks for the exact folder.
 */
function notedLater(trees: Record<string, NotedTree>, id: string): NotedTree | null {
  if (!birthMoves.back) return null;
  const split = (key: string) => [key.slice(0, key.lastIndexOf(":")), BigInt(key.slice(key.lastIndexOf(":") + 1))] as const;
  const [number, born] = split(id);
  const later = Object.keys(trees).filter((key) => { const [n, b] = split(key); return n === number && born > 0n && b > born; });
  const tree = later.length === 1 ? trees[later[0]] : null;
  return tree && namesOrHolds(listedPaths(), tree.path) ? tree : null;
}

/** Whether `listed` names `tree`, or a path in it. */
const namesOrHolds = (listed: Set<string>, tree: string): boolean => listed.has(tree) || [...listed].some((p) => p.startsWith(`${tree}/`));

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
export function noteHeldTrees(now = Date.now()): void {
  if ("unreadable" in readTreePolicy()) return; // an unreadable list drops nothing noted
  const listed = listedPaths();
  const was = readRecord();
  const trees = Object.fromEntries(Object.entries(was).filter(([, t]) => namesOrHolds(listed, t.path)));
  const stood = new Set<string>();
  for (const { at, gitDir } of standingHeld()) {
    const id = folderKey(at);
    if (!id) continue;
    stood.add(id);
    const before = trees[id]?.path === at ? trees[id] : null;
    const own = ownGitDir(at);
    let head: string | null = null;
    try { head = own && fs.readFileSync(path.join(own, "HEAD"), "utf-8").trim(); } catch { /* its git directory is gone */ }
    trees[id] = { path: at, head: head ?? before?.head ?? null, repo: gitDir ? path.dirname(path.dirname(path.dirname(gitDir))) : null, since: before?.since ?? now };
  }
  for (const id of Object.keys(trees)) if (!stood.has(id)) trees[id] = { ...trees[id], since: null };
  if (JSON.stringify(trees) !== JSON.stringify(was)) writeFileAtomic(heldRecordFile(), `${JSON.stringify({ trees }, null, 2)}\n`);
}

/** What was noted of the folder now at `dir`, by its identity. */
export function notedTree(dir: string): NotedTree | null {
  const id = folderKey(dir);
  if (!id) return null;
  const trees = readRecord();
  return trees[id] ?? notedLater(trees, id);
}

/** Where the tree in `trash` stood if git named it after its folder, or null. */
export function namedPathOf(trash: string): string | null {
  const gitDir = linkedGitDir(trash);
  return gitDir && realSpelling(path.join(path.dirname(trash), path.basename(gitDir)));
}

/** The checkouts of which a tree noted at `former` was a worktree. A delete that found the disk busy may have left its trash there. */
export const reposOf = (former: string): string[] => [...new Set(Object.values(readRecord()).flatMap((t) => (t.path === former && t.repo ? [t.repo] : [])))];

/** Why the list keeps `trash` that does not say where it stood, though its folder or git's name for it does; or null. */
export function unplacedHeld(trash: string): string | null {
  const at = notedTree(trash)?.path ?? namedPathOf(trash);
  return at && heldReason(at);
}

/** Whether `trash` that nothing places may be a listed tree: not when it is another noted folder, nor when every listed path has held one folder since before it was trashed. */
export function mayBeHeld(trash: string): boolean {
  if (notedTree(trash)) return false;
  const at = fs.statSync(trash, { throwIfNoEntry: false })?.mtimeMs;
  if (at === undefined) return false;
  const noted = readRecord();
  return [...listedPaths()].some((p) => {
    const id = folderKey(p);
    if (id && path.basename(p).startsWith(TRASH_PREFIX)) return false; // that one is in the trash itself
    const was = id && noted[id];
    return !was || was.path !== p || was.since === null || was.since > at;
  });
}
