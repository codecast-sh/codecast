import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { starterEntries, startersAtHand, treeStarters } from "./starter.js";
import type { WorkspaceManifest } from "./types.js";

/** Each starter the deploy step wrote, by its path, and the hash of what it wrote: two while one is being replaced. */
type Written = Record<string, string[]>;

const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The hash of the regular file at `rel`, or null when there is none or a folder on the way is a link. */
function hashAt(tree: string, rel: string): string | null {
  const file = path.join(tree, rel);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  if (fs.realpathSync(path.dirname(file)) !== path.join(fs.realpathSync(tree), path.dirname(rel))) return null;
  return hashOf(fs.readFileSync(file));
}

function readWritten(record: string): Written {
  try { return JSON.parse(fs.readFileSync(record, "utf-8")) as Written; } catch { return {}; }
}

function save(record: string, written: Written): void {
  if (!Object.keys(written).length) return fs.rmSync(record, { force: true });
  fs.writeFileSync(`${record}.new`, `${JSON.stringify(written)}\n`);
  fs.renameSync(`${record}.new`, record);
}

/**
 * The starters of a kept deploy tree at the commit it stands on now. One the step wrote, and nobody changed since, is
 * written again when its tracked source is another; any other file there stays. In a tree that was only moved a link
 * at a starter path refuses the deploy (cast ws starter replaces it). `record` lies outside the tree.
 */
export function keptTreeStarters(manifest: WorkspaceManifest, repo: string, tree: string, name: string, opts: { moved: boolean; record: string }): void {
  const { moved, record } = opts;
  const starters = startersAtHand([repo, tree], [manifest]);
  const rels = Object.keys(starters);
  const known = moved ? readWritten(record) : {};
  // A tree made just now has them from acquire.
  const ours: Written = {};
  for (const rel of rels) {
    const hash = hashAt(tree, rel);
    if (hash && (!moved || known[rel]?.includes(hash))) ours[rel] = [hash];
  }
  if (!moved) return save(record, ours);
  // Every source is read before anything goes, so one that is in no commit refuses with the tree as it was.
  const stale = starterEntries(tree, Object.fromEntries(Object.keys(ours).map((rel) => [rel, starters[rel]!])))
    .map(({ rel, content }) => ({ rel, hash: hashOf(content) })).filter(({ rel, hash }) => ours[rel]![0] !== hash);
  // On record before the first write: a step killed part way still knows its own files.
  for (const { rel, hash } of stale) ours[rel]!.push(hash);
  save(record, ours);
  for (const { rel } of stale) fs.unlinkSync(path.join(tree, rel));
  const { written } = treeStarters(manifest, repo, tree, name, "refuse");
  for (const rel of new Set([...Object.keys(ours), ...written])) {
    const hash = hashAt(tree, rel);
    if (hash) ours[rel] = [hash];
  }
  save(record, ours);
}
