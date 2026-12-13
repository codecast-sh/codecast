/**
 * The content a shared checkout's file grew from, when that is not HEAD's: the
 * blob a change froze from it before landing elsewhere (ct-110113).
 *
 * The change flow freezes a session's edits from the checkout, lands them from
 * its own worktree, and leaves the edits where they were. Levelled from HEAD's
 * content, such an edit is a three-way merge of the session's change against
 * main's rebased copy of it, which conflicts whenever main also moved nearby,
 * and one conflict holds the whole checkout (the Nov 26 freeze, 723 commits).
 * Levelled from the frozen blob, the disk equals the base and main's version is
 * written: the copy is simply replaced by what landed.
 *
 * A base is recorded only for a file whose disk still holds exactly the frozen
 * blob, so it is never a guess: a file the session kept editing, or a change
 * frozen from another checkout, keeps HEAD's base. The record lives in the
 * checkout's git dir and is dropped once a level reaches the commit that landed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { gitTry } from "../wipSnapshot.js";
import { isAncestor } from "./replay.js";
import { levelCheckout, worktreeBlobs, type LevelResult } from "./level.js";

/** Per path: the blob it grew from (null: the freeze deleted it) and the commit that landed it. */
export type LevelBases = Record<string, { base: string | null; landed: string }>;

const basesFile = (gitDir: string) => path.join(gitDir, "codecast", "level-bases.json");

export function readLevelBases(gitDir: string): LevelBases {
  try {
    const data = JSON.parse(fs.readFileSync(basesFile(gitDir), "utf-8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeLevelBases(gitDir: string, bases: LevelBases): void {
  const file = basesFile(gitDir);
  if (!Object.keys(bases).length) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(bases, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/**
 * The record as a level from `head` onto `target` uses it, as levelCheckout's `worktreeBase`. Every level of a shared
 * checkout goes through this (the sweep and `cast land level` alike), so they agree on each file. A record HEAD already
 * holds the landing of is spent, whatever moved HEAD there, and is dropped first; of the rest, only a base whose landing
 * `target` holds applies, since before that main's version would drop the edit until the next level.
 */
export async function recordedBases(root: string, gitDir: string, head: string, target: string): Promise<Map<string, string | null>> {
  await pruneLevelBases(root, gitDir, head);
  const out = new Map<string, string | null>();
  const known = new Map<string, boolean>();
  for (const [p, b] of Object.entries(readLevelBases(gitDir))) {
    if (!known.has(b.landed)) known.set(b.landed, await isAncestor(root, b.landed, target).catch(() => false));
    if (known.get(b.landed)) out.set(p, b.base);
  }
  return out;
}

/**
 * Record the frozen blob of each of `paths` at `frozen` as its base, for those whose disk in `root` still holds that
 * blob. Returns the paths recorded.
 */
export async function recordLevelBases(root: string, gitDir: string, frozen: string, paths: string[], landed: string): Promise<string[]> {
  if (!paths.length) return [];
  const listing = (await gitTry(root, ["ls-tree", "-z", frozen, "--", ...paths.map((p) => `:(literal)${p}`)])) ?? "";
  const atFreeze = new Map<string, string>();
  for (const line of listing.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    atFreeze.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2]);
  }
  const disk = await worktreeBlobs(root, paths);
  const bases = readLevelBases(gitDir);
  const recorded: string[] = [];
  for (const p of paths) {
    const base = atFreeze.get(p) ?? null;
    if ((disk.get(p) ?? null) !== base) continue;
    bases[p] = { base, landed };
    recorded.push(p);
  }
  if (recorded.length) writeLevelBases(gitDir, bases);
  return recorded;
}

/** Level a shared checkout onto `target` with its record (recordedBases), spending it once level: the sweep and `cast land level` both level through this. */
export async function levelWithRecord(root: string, target: string, opts: { rewritten?: boolean; dryRun?: boolean; refLast?: boolean } = {}): Promise<LevelResult> {
  const rev = async (...args: string[]) => (await gitTry(root, ["rev-parse", ...args])) ?? "";
  const [gitDir, head, to] = await Promise.all([rev("--absolute-git-dir"), rev("HEAD"), rev(`${target}^{commit}`)]);
  const worktreeBase = gitDir && head && to ? await recordedBases(root, gitDir, head, to) : undefined;
  const result = await levelCheckout(root, target, { ...opts, ...(worktreeBase ? { worktreeBase } : {}) });
  if (result.ok && !opts.dryRun && gitDir) await pruneLevelBases(root, gitDir, result.to);
  return result;
}

/** After a level onto `to`: drop the bases whose change `to` holds. */
export async function pruneLevelBases(root: string, gitDir: string, to: string): Promise<void> {
  const bases = readLevelBases(gitDir);
  const entries = Object.entries(bases);
  if (!entries.length) return;
  const held = new Map<string, boolean>();
  for (const [p, b] of entries) {
    if (!held.has(b.landed)) held.set(b.landed, await isAncestor(root, b.landed, to).catch(() => false));
    if (held.get(b.landed)) delete bases[p];
  }
  if (Object.keys(bases).length !== entries.length) writeLevelBases(gitDir, bases);
}
